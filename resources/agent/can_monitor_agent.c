/*
 * CAN variable monitor agent for Keil/Cortex-M projects.
 *
 * This file is used by the monitor upper computer.
 * It stays quiet until the upper computer connects, then serves variable
 * values over CAN.
 *
 * Integration for HP6-style projects:
 *   1. Add this file once to the active Keil target.
 *   2. Call CanMonitor_Process() once at the end of the main-loop path.
 *
 * This is a tool-owned file. The installer validates its complete content,
 * replaces older managed copies, and normalizes the single process hook.
 *
 * The agent automatically senses free CAN receive table slots and registers
 * MON_REQ_ID and MON_GPS_BOOT_REQ_ID. You do not need to manually calculate
 * the i++ order.
 *
 * Note:
 *   Merely copying this file to Src is not enough for classic Keil projects
 *   unless the .uvproj already compiles every .c file automatically and calls
 *   CanMonitor_Process() from existing code.
 */

#include "CanOpen.h"

#define CAN_MONITOR_FIRMWARE_VERSION 0x2026093EUL
#define CAN_MONITOR_AGENT_VERSION 0x2026093EUL

/* Set by the project installer: bit 0 = 32K local, bit 1 = 32K AHB RAM.
 * Unknown targets retain the original 16K + 16K limits. */
#ifndef CAN_MONITOR_RAM_PROFILE
#define CAN_MONITOR_RAM_PROFILE 3
#endif

#ifndef CAN_MONITOR_ENABLE_CAN2
#define CAN_MONITOR_ENABLE_CAN2 1
#endif

#define CAN_MONITOR_SEND_XLEN       1
#define CAN_MONITOR_SEND_CHAN_LEN   2
#define CAN_MONITOR_SEND_CHAN_FIXED 3
#define CAN_MONITOR_SEND_MAILBOX    4

#ifndef CAN_MONITOR_CAN1_SEND_STYLE
#define CAN_MONITOR_CAN1_SEND_STYLE 1
#endif

#ifndef MON_REQ_ID
#define MON_REQ_ID       0x7F0
#endif

#ifndef MON_ACK_ID
#define MON_ACK_ID       0x7F1
#endif

#ifndef MON_TABLE_ID
#define MON_TABLE_ID     0x7F2
#endif

#ifndef MON_SNAPSHOT_BASE_ID
#define MON_SNAPSHOT_BASE_ID 0x7F4
#endif

#ifndef MON_GPS_BOOT_REQ_ID
#define MON_GPS_BOOT_REQ_ID 0x5A0
#endif

#ifndef MON_GPS_BOOT_ACK_ID
#define MON_GPS_BOOT_ACK_ID 0x5A1
#endif

#ifndef MON_RESET_DELAY_TICKS
#define MON_RESET_DELAY_TICKS 50
#endif

#ifndef MON_RESET_MAX_WAIT_POLLS
#define MON_RESET_MAX_WAIT_POLLS 50000UL
#endif

#define MON_CMD_READ     0xA5
#define MON_ACK_READ     0x5A
#define MON_CMD_OPEN     0xA0
#define MON_CMD_CLOSE    0xA1
#define MON_CMD_REBOOT   0xA2
#define MON_ACK_REBOOT   0xA3
#define MON_CMD_WRITE1   0xA6
#define MON_CMD_WRITE2   0xA7
#define MON_CMD_FORCE1   0xA8
#define MON_CMD_FORCE2   0xA9
#define MON_CMD_RELEASE  0xAA
#define MON_ACK_WRITE    0x6A
#define MON_CMD_CONTROL  0xAC
#define MON_ACK_CONTROL  0xCA
#define MON_CMD_INFO     0xAD
#define MON_ACK_INFO     0xDA
#define MON_CMD_TRACE    0xB0
#define MON_ACK_TRACE    0xB1
#define MON_CMD_NATIVE_WRITE1 0xB2
#define MON_CMD_NATIVE_WRITE2 0xB3
#define MON_CMD_NATIVE_WRITE4 0xB4
#define MON_CMD_TABLE_BEGIN  0xC0
#define MON_CMD_TABLE_COMMIT 0xC2
#define MON_CMD_SNAPSHOT_POLL 0xC3
#define MON_CMD_SNAPSHOT_READONLY 0xC4
#define MON_ACK_TABLE_BEGIN  0xD0
#define MON_ACK_TABLE_ENTRY  0xD1
#define MON_ACK_TABLE_COMMIT 0xD2
#define MON_SNAPSHOT_PROTOCOL_VERSION 3
#define MON_SNAPSHOT_PAYLOAD_BYTES 6
#define MON_TABLE_MAX_SLOTS 512
#define MON_ONLINE_WINDOW 1
#define MON_FORCE_SLOTS  8
#define MON_RUN_NORMAL   0
#define MON_RUN_PAUSE    1
#define MON_RUN_STEP     2

extern unsigned char CAN1_RBuf[8];
extern unsigned long gRcvCanID[2][ID_RCV_NUM];
extern unsigned char CAN1_Get_Data(unsigned int vID);
#if CAN_MONITOR_CAN1_SEND_STYLE == CAN_MONITOR_SEND_XLEN
extern void CAN_SendXLen(unsigned long vID, unsigned char* vpData, char vLen);
#elif CAN_MONITOR_CAN1_SEND_STYLE == CAN_MONITOR_SEND_CHAN_LEN
extern void CAN_SendLen(unsigned char vChn, unsigned long vID, unsigned char* vpData, char vLen);
#elif CAN_MONITOR_CAN1_SEND_STYLE == CAN_MONITOR_SEND_CHAN_FIXED
extern void CAN_Send(unsigned char vChn, unsigned long vID, unsigned char* vpData);
#elif CAN_MONITOR_CAN1_SEND_STYLE == CAN_MONITOR_SEND_MAILBOX
/* CAN_MSG, CAN1 and CAN1_SendMessage are declared by the actual CAN interface. */
#else
#error Unsupported CAN_MONITOR_CAN1_SEND_STYLE
#endif

#if CAN_MONITOR_ENABLE_CAN2
extern unsigned char CAN2_RBuf[8];
extern unsigned long gRcvCan2ID[2][ID_RCV_NUM];
extern unsigned char CAN2_Get_Data(unsigned int vID);
extern void CAN2_SendXLen(unsigned long vID, unsigned char* vpData, char vLen);
#endif

typedef void (*CanMonitor_SendFunc)(unsigned long vID, unsigned char* vpData, char vLen);

#if CAN_MONITOR_CAN1_SEND_STYLE == CAN_MONITOR_SEND_MAILBOX
/* ponytail: three replies per CAN1 poll; increase only if the protocol adds request IDs. */
static CAN_MSG gCanMonitorMailboxTx[3];
static unsigned char gCanMonitorMailboxCount = 0;

static void CanMonitor_ServiceMailboxTx(void)
{
    unsigned char i;
    while(gCanMonitorMailboxCount != 0)
    {
        if((CAN1->SR & 0x00040404UL) == 0 ||
           !CAN1_SendMessage(&gCanMonitorMailboxTx[0])) return;
        for(i = 1; i < gCanMonitorMailboxCount; i++)
            gCanMonitorMailboxTx[i-1] = gCanMonitorMailboxTx[i];
        gCanMonitorMailboxCount--;
    }
}
#endif

static void CanMonitor_SendCan1(unsigned long vID, unsigned char* vpData, char vLen)
{
#if CAN_MONITOR_CAN1_SEND_STYLE == CAN_MONITOR_SEND_XLEN
    CAN_SendXLen(vID, vpData, vLen);
#elif CAN_MONITOR_CAN1_SEND_STYLE == CAN_MONITOR_SEND_CHAN_LEN
    CAN_SendLen(0, vID, vpData, vLen);
#elif CAN_MONITOR_CAN1_SEND_STYLE == CAN_MONITOR_SEND_MAILBOX
    CAN_MSG *tx;
    unsigned char i;
    if(gCanMonitorMailboxCount >= 3 || vLen < 0 || vLen > 8) return;
    tx = &gCanMonitorMailboxTx[gCanMonitorMailboxCount];
    tx->Frame = ((unsigned long)vLen) << 16;
    tx->MsgID = vID;
    tx->DataA = 0;
    tx->DataB = 0;
    for(i = 0; i < (unsigned char)vLen; i++)
    {
        if(i < 4) tx->DataA |= ((unsigned long)vpData[i]) << (i * 8);
        else tx->DataB |= ((unsigned long)vpData[i]) << ((i-4) * 8);
    }
    gCanMonitorMailboxCount++;
#else
    (void)vLen;
    CAN_Send(0, vID, vpData);
#endif
}

typedef struct
{
    unsigned char active;
    unsigned char len;
    unsigned long addr;
    unsigned short value;
} CanMonitor_ForceSlot;

static unsigned char gCanMonitorOnline = 0;
static unsigned char gCanMonitorRegistered = 0;
static unsigned char gCanMonitorCan1Registered = 0;
static unsigned int gCanMonitorCan1Slots[3];
#if CAN_MONITOR_ENABLE_CAN2
static unsigned char gCanMonitorCan2Registered = 0;
static unsigned int gCanMonitorCan2Slots[3];
#endif
static unsigned char gCanMonitorForceActive = 0;
static volatile unsigned short gCanMonitorTraceId = 0;
static unsigned char gCanMonitorLastRxValid[4];
static unsigned char gCanMonitorLastRx[4][8];
static CanMonitor_ForceSlot gCanMonitorForceSlots[MON_FORCE_SLOTS];
static unsigned char gCanMonitorRunMode = MON_RUN_NORMAL;
static unsigned char gCanMonitorStepPending = 0;
static unsigned char gCanMonitorResetPending = 0;
static unsigned char gCanMonitorResetAckQueued = 0;
static unsigned char gCanMonitorResetAckLen = 0;
static unsigned short gCanMonitorResetTicks = 0;
static unsigned long gCanMonitorResetWaitPolls = 0;
static unsigned long gCanMonitorResetAckId = 0;
static unsigned char gCanMonitorResetAck[8];
static CanMonitor_SendFunc gCanMonitorResetSendFunc = 0;
static CanMonitor_SendFunc gCanMonitorRoleSendFunc = 0;
/* v2 wire packets remain unchanged; v3 is selected only by TABLE_BEGIN. */
static unsigned char gCanMonitorTableProtocol = 2;
static unsigned long gCanMonitorTableAddr[MON_TABLE_MAX_SLOTS];
static unsigned char gCanMonitorTableLen[MON_TABLE_MAX_SLOTS];
static unsigned short gCanMonitorTableCount = 0;
static unsigned short gCanMonitorSnapshotBytes = 0;
static unsigned short gCanMonitorSnapshotFrames = 0;
static unsigned short gCanMonitorSnapshotFrame = 0;
/* Each sample is captured before transmission. At most 1024 additional RAM bytes. */
static unsigned char gCanMonitorSnapshotData[MON_TABLE_MAX_SLOTS * 4];
static unsigned char gCanMonitorReadOnlySnapshot = 0;
static unsigned char gCanMonitorReadOnlyToken = 0;
static unsigned char gCanMonitorTableGeneration = 0;
static unsigned char gCanMonitorSnapshotCycle = 0;
static unsigned char gCanMonitorTableConfigured = 0;
static unsigned char gCanMonitorSnapshotActive = 0;
static unsigned char gCanMonitorSnapshotCredits = 0;
static CanMonitor_SendFunc gCanMonitorSnapshotSendFunc = 0;

#if CAN_MONITOR_CAN1_SEND_STYLE != CAN_MONITOR_SEND_MAILBOX
extern CAN_MSG MsgBuf_TX1[ID_SEND_NUM];
#endif
#if CAN_MONITOR_ENABLE_CAN2
extern CAN_MSG MsgBuf_TX2[ID_SEND_NUM];
#endif

#if CAN_MONITOR_CAN1_SEND_STYLE != CAN_MONITOR_SEND_MAILBOX || CAN_MONITOR_ENABLE_CAN2
static unsigned char CanMonitor_TxQueueIdle(CAN_MSG *queue)
{
    unsigned char i;

    for(i = 0; i < ID_SEND_NUM; i++)
    {
        if(queue[i].vEmpty != 0)
        {
            return 0;
        }
    }

    return 1;
}

static unsigned char CanMonitor_TxQueueHasFree(CAN_MSG *queue)
{
    unsigned char i;

    for(i = 0; i < ID_SEND_NUM; i++)
    {
        if(queue[i].vEmpty == 0)
        {
            return 1;
        }
    }

    return 0;
}

#endif

static unsigned char CanMonitor_Can1TxIdle(void)
{
#if CAN_MONITOR_CAN1_SEND_STYLE == CAN_MONITOR_SEND_MAILBOX
    return gCanMonitorMailboxCount == 0 && (CAN1->SR & 0x00040404UL) == 0x00040404UL;
#else
    return CanMonitor_TxQueueIdle(MsgBuf_TX1);
#endif
}

static unsigned char CanMonitor_Can1TxHasFree(void)
{
#if CAN_MONITOR_CAN1_SEND_STYLE == CAN_MONITOR_SEND_MAILBOX
    return gCanMonitorMailboxCount < 3;
#else
    return CanMonitor_TxQueueHasFree(MsgBuf_TX1);
#endif
}

static unsigned char CanMonitor_ResetCanQueueIdle(void)
{
    if(gCanMonitorResetSendFunc == CanMonitor_SendCan1)
    {
        return CanMonitor_Can1TxIdle();
    }

#if CAN_MONITOR_ENABLE_CAN2
    if(gCanMonitorResetSendFunc == CAN2_SendXLen)
    {
        return CanMonitor_TxQueueIdle(MsgBuf_TX2);
    }
#endif

    return 0;
}

static unsigned char CanMonitor_ResetCanQueueHasFree(void)
{
    if(gCanMonitorResetSendFunc == CanMonitor_SendCan1)
    {
        return CanMonitor_Can1TxHasFree();
    }

#if CAN_MONITOR_ENABLE_CAN2
    if(gCanMonitorResetSendFunc == CAN2_SendXLen)
    {
        return CanMonitor_TxQueueHasFree(MsgBuf_TX2);
    }
#endif

    return 0;
}

static unsigned char CanMonitor_SnapshotCanIdle(void)
{
    if(gCanMonitorSnapshotSendFunc == CanMonitor_SendCan1)
    {
        return CanMonitor_Can1TxIdle();
    }

#if CAN_MONITOR_ENABLE_CAN2
    if(gCanMonitorSnapshotSendFunc == CAN2_SendXLen)
    {
        return CanMonitor_TxQueueIdle(MsgBuf_TX2);
    }
#endif

    return 0;
}

static unsigned char CanMonitor_CheckSum(unsigned char *p, unsigned char len)
{
    unsigned char i;
    unsigned char sum = 0;

    for(i = 0; i < len; i++)
    {
        sum += p[i];
    }

    return sum;
}

static unsigned short CanMonitor_Crc16Byte(unsigned short crc, unsigned char value)
{
    unsigned char bit;

    crc ^= ((unsigned short)value) << 8;
    for(bit = 0; bit < 8; bit++)
    {
        if(crc & 0x8000)
        {
            crc = (unsigned short)((crc << 1) ^ 0x1021);
        }
        else
        {
            crc <<= 1;
        }
    }

    return crc;
}

static unsigned short CanMonitor_TableCrc(void)
{
    unsigned short crc;
    unsigned short slot;
    unsigned long addr;

    crc = 0xffff;
    for(slot = 0; slot < gCanMonitorTableCount; slot++)
    {
        addr = gCanMonitorTableAddr[slot];
        crc = CanMonitor_Crc16Byte(crc, (unsigned char)slot);
        if(gCanMonitorTableProtocol == 3)
        {
            crc = CanMonitor_Crc16Byte(crc, (unsigned char)(slot >> 8));
        }
        crc = CanMonitor_Crc16Byte(crc, (unsigned char)(addr & 0xff));
        crc = CanMonitor_Crc16Byte(crc, (unsigned char)((addr >> 8) & 0xff));
        crc = CanMonitor_Crc16Byte(crc, (unsigned char)((addr >> 16) & 0xff));
        crc = CanMonitor_Crc16Byte(crc, (unsigned char)((addr >> 24) & 0xff));
        crc = CanMonitor_Crc16Byte(crc, gCanMonitorTableLen[slot]);
    }

    return crc;
}

static unsigned short CanMonitor_DecodeTableCount(unsigned char encoded, unsigned char protocol, unsigned char high)
{
    if(protocol == 3)
    {
        if(high > 1) return 0;
        return (unsigned short)(1 + encoded + (((unsigned short)high) << 8));
    }
    return encoded == 0 ? 256 : encoded;
}

static unsigned char CanMonitor_EncodeTableCount(unsigned short count)
{
    if(gCanMonitorTableProtocol == 3) return (unsigned char)(count - 1);
    return count >= 256 ? 0 : (unsigned char)count;
}

static unsigned char CanMonitor_IsRamAddr(unsigned long addr, unsigned char len)
{
    unsigned long end;

    if(len == 0)
    {
        return 0;
    }

    end = addr + len - 1;
    if(end < addr)
    {
        return 0;
    }

    if((addr >= 0x10000000) && (end <= 0x10003FFFUL + ((CAN_MONITOR_RAM_PROFILE & 1) ? 0x4000UL : 0)))
    {
        return 1;
    }

    if((addr >= 0x2007C000) && (end <= 0x2007FFFFUL + ((CAN_MONITOR_RAM_PROFILE & 2) ? 0x4000UL : 0)))
    {
        return 1;
    }

    return 0;
}

static unsigned char CanMonitor_WriteMemory(unsigned long addr, unsigned char len, unsigned short value)
{
    if((len != 1) && (len != 2))
    {
        return 2;
    }

    if(!CanMonitor_IsRamAddr(addr, len))
    {
        return 1;
    }

    if(len == 1)
    {
        *((volatile unsigned char *)addr) = (unsigned char)(value & 0xff);
    }
    else
    {
        *((volatile unsigned short *)addr) = value;
    }

    return 0;
}

static void CanMonitor_ApplyForces(void)
{
    unsigned char i;

    if(!gCanMonitorForceActive)
    {
        return;
    }

    for(i = 0; i < MON_FORCE_SLOTS; i++)
    {
        if(gCanMonitorForceSlots[i].active)
        {
            CanMonitor_WriteMemory(
                gCanMonitorForceSlots[i].addr,
                gCanMonitorForceSlots[i].len,
                gCanMonitorForceSlots[i].value);
        }
    }
}

static unsigned char CanMonitor_SetForce(unsigned long addr, unsigned char len, unsigned short value)
{
    unsigned char i;
    unsigned char freeIndex;
    unsigned char status;

    status = CanMonitor_WriteMemory(addr, len, value);
    if(status != 0)
    {
        return status;
    }

    freeIndex = 0xff;
    for(i = 0; i < MON_FORCE_SLOTS; i++)
    {
        if(gCanMonitorForceSlots[i].active &&
           (gCanMonitorForceSlots[i].addr == addr) &&
           (gCanMonitorForceSlots[i].len == len))
        {
            gCanMonitorForceSlots[i].value = value;
            return 0;
        }

        if((freeIndex == 0xff) && (!gCanMonitorForceSlots[i].active))
        {
            freeIndex = i;
        }
    }

    if(freeIndex == 0xff)
    {
        return 3;
    }

    gCanMonitorForceSlots[freeIndex].active = 1;
    gCanMonitorForceSlots[freeIndex].addr = addr;
    gCanMonitorForceSlots[freeIndex].len = len;
    gCanMonitorForceSlots[freeIndex].value = value;
    gCanMonitorForceActive = 1;
    return 0;
}

static unsigned char CanMonitor_ReleaseForce(unsigned long addr)
{
    unsigned char i;

    gCanMonitorForceActive = 0;

    for(i = 0; i < MON_FORCE_SLOTS; i++)
    {
        if(gCanMonitorForceSlots[i].active && (gCanMonitorForceSlots[i].addr == addr))
        {
            gCanMonitorForceSlots[i].active = 0;
        }
        if(gCanMonitorForceSlots[i].active)
        {
            gCanMonitorForceActive = 1;
        }
    }

    return 0;
}

static void CanMonitor_SendWriteAck(CanMonitor_SendFunc sendFunc, unsigned char seq, unsigned char status, unsigned char len, unsigned char command)
{
    unsigned char tx[8] = {0};

    tx[0] = MON_ACK_WRITE;
    tx[1] = seq;
    tx[2] = status;
    tx[3] = len;
    tx[4] = command;
    tx[5] = 0;
    tx[6] = 0;
    tx[7] = CanMonitor_CheckSum(tx, 7);
    sendFunc(MON_ACK_ID, tx, 8);
}

static unsigned char CanMonitor_IsRuntimeControlFrame(unsigned char *rx)
{
    if(rx[7] != CanMonitor_CheckSum(rx, 7))
    {
        return 0;
    }

    if((rx[2] != 'K') || (rx[3] != 'X') || (rx[4] != 'R') || (rx[5] != 'T'))
    {
        return 0;
    }

    return 1;
}

static void CanMonitor_SendControlAck(CanMonitor_SendFunc sendFunc, unsigned char seq, unsigned char status, unsigned char mode)
{
    unsigned char tx[8] = {0};

    tx[0] = MON_ACK_CONTROL;
    tx[1] = seq;
    tx[2] = status;
    tx[3] = mode;
    tx[4] = 0;
    tx[5] = 0;
    tx[6] = 0;
    tx[7] = CanMonitor_CheckSum(tx, 7);
    sendFunc(MON_ACK_ID, tx, 8);
}

static void CanMonitor_ResetSnapshotCursor(void)
{
    gCanMonitorSnapshotFrame = 0;
    gCanMonitorSnapshotCycle = 0;
}

static void CanMonitor_SendTableControlAck(
    CanMonitor_SendFunc sendFunc,
    unsigned char ack,
    unsigned char seq,
    unsigned char status)
{
    unsigned char tx[8] = {0};

    tx[0] = ack;
    tx[1] = seq;
    tx[2] = status;
    tx[3] = gCanMonitorTableGeneration;
    tx[4] = CanMonitor_EncodeTableCount(gCanMonitorTableCount);
    tx[5] = gCanMonitorTableProtocol == 3 ? (unsigned char)((gCanMonitorTableCount - 1) >> 8) : 0;
    tx[6] = gCanMonitorTableProtocol;
    tx[7] = CanMonitor_CheckSum(tx, 7);
    sendFunc(MON_ACK_ID, tx, 8);
}

static void CanMonitor_SendTableEntryAck(
    CanMonitor_SendFunc sendFunc,
    unsigned short slot,
    unsigned char status,
    unsigned char len,
    unsigned char attempt)
{
    unsigned char tx[8] = {0};

    tx[0] = MON_ACK_TABLE_ENTRY;
    tx[1] = (unsigned char)slot;
    tx[2] = status;
    tx[3] = gCanMonitorTableGeneration;
    tx[4] = len;
    tx[5] = (unsigned char)(attempt | (gCanMonitorTableProtocol == 3 ? (slot >> 8) << 7 : 0));
    tx[6] = gCanMonitorTableProtocol;
    tx[7] = CanMonitor_CheckSum(tx, 7);
    sendFunc(MON_ACK_ID, tx, 8);
}

#if defined(__CC_ARM)
__weak
#elif defined(__GNUC__)
__attribute__((weak))
#endif
unsigned char UartBridge_RoleReply(unsigned char *tx)
{
    (void)tx;
    return 0;
}

static void CanMonitor_HandleTableControl(unsigned char *rx, CanMonitor_SendFunc sendFunc)
{
    unsigned short count;
    unsigned short slot;
    unsigned short expectedCrc;
    unsigned short actualCrc;
    unsigned char status;

    status = 0;
    if(rx[7] != CanMonitor_CheckSum(rx, 7))
    {
        return;
    }

    if(rx[0] == MON_CMD_TABLE_BEGIN)
    {
        count = CanMonitor_DecodeTableCount(rx[3], rx[5], rx[6]);
        if(((rx[5] != 2) && (rx[5] != 3)) ||
           (count == 0) ||
           (count > (rx[5] == 3 ? MON_TABLE_MAX_SLOTS : 256)))
        {
            status = 2;
        }
        else
        {
            gCanMonitorTableProtocol = rx[5];
            gCanMonitorReadOnlySnapshot = 0;
            gCanMonitorTableGeneration = rx[2];
            gCanMonitorTableCount = count;
            gCanMonitorTableConfigured = 0;
            gCanMonitorSnapshotActive = 0;
            gCanMonitorSnapshotCredits = 0;
            gCanMonitorSnapshotSendFunc = sendFunc;
            for(slot = 0; slot < MON_TABLE_MAX_SLOTS; slot++)
            {
                gCanMonitorTableLen[slot] = 0;
            }
            CanMonitor_ResetSnapshotCursor();
        }

        CanMonitor_SendTableControlAck(sendFunc, MON_ACK_TABLE_BEGIN, rx[1], status);
        return;
    }

    if(rx[0] != MON_CMD_TABLE_COMMIT)
    {
        return;
    }

    count = CanMonitor_DecodeTableCount(rx[3], gCanMonitorTableProtocol, rx[6] >> 7);
    if(((rx[6] & (gCanMonitorTableProtocol == 3 ? 0x7f : 0xff)) != gCanMonitorTableProtocol) ||
       (rx[2] != gCanMonitorTableGeneration) ||
       (count != gCanMonitorTableCount) ||
       (count == 0))
    {
        status = 2;
    }

    if(status == 0)
    {
        for(slot = 0; slot < gCanMonitorTableCount; slot++)
        {
            if(gCanMonitorTableLen[slot] == 0)
            {
                status = 3;
                break;
            }
        }
    }

    expectedCrc = (unsigned short)(((unsigned short)rx[4]) | (((unsigned short)rx[5]) << 8));
    actualCrc = CanMonitor_TableCrc();
    if((status == 0) && (expectedCrc != actualCrc))
    {
        status = 4;
    }

    if(status == 0)
    {
        gCanMonitorSnapshotBytes = 0;
        for(slot = 0; slot < gCanMonitorTableCount; slot++)
        {
            gCanMonitorSnapshotBytes += gCanMonitorTableLen[slot];
        }
        gCanMonitorSnapshotFrames =
            (unsigned short)((gCanMonitorSnapshotBytes + (gCanMonitorTableProtocol == 3 ? 4 : 5)) /
            (gCanMonitorTableProtocol == 3 ? 5 : MON_SNAPSHOT_PAYLOAD_BYTES));
        gCanMonitorTableConfigured = 1;
        gCanMonitorSnapshotActive = gCanMonitorOnline ? 1 : 0;
        gCanMonitorSnapshotCredits = 0;
        gCanMonitorSnapshotSendFunc = sendFunc;
        CanMonitor_ResetSnapshotCursor();
    }

    CanMonitor_SendTableControlAck(sendFunc, MON_ACK_TABLE_COMMIT, rx[1], status);
}

static void CanMonitor_HandleTableEntry(unsigned char *rx, CanMonitor_SendFunc sendFunc)
{
    unsigned short slot;
    unsigned char len;
    unsigned char attempt;
    unsigned char status;
    unsigned long addr;

    if(rx[7] != CanMonitor_CheckSum(rx, 7))
    {
        return;
    }

    slot = (unsigned short)(rx[0] | (gCanMonitorTableProtocol == 3 ? ((unsigned short)(rx[5] & 0x80)) << 1 : 0));
    len = rx[5] & 0x07;
    attempt = (rx[5] >> 3) & (gCanMonitorTableProtocol == 3 ? 0x0f : 0x1f);
    addr  = ((unsigned long)rx[1]);
    addr |= ((unsigned long)rx[2]) << 8;
    addr |= ((unsigned long)rx[3]) << 16;
    addr |= ((unsigned long)rx[4]) << 24;
    status = 0;

    if((gCanMonitorTableCount == 0) || (rx[6] != gCanMonitorTableGeneration))
    {
        status = 4;
    }
    else if(((unsigned short)slot) >= gCanMonitorTableCount)
    {
        status = 3;
    }
    else if((len != 1) && (len != 2) && (len != 4))
    {
        status = 2;
    }
    else if(!CanMonitor_IsRamAddr(addr, len))
    {
        status = 1;
    }
    else
    {
        gCanMonitorTableAddr[slot] = addr;
        gCanMonitorTableLen[slot] = len;
        gCanMonitorSnapshotSendFunc = sendFunc;
    }

    CanMonitor_SendTableEntryAck(sendFunc, slot, status, len, attempt);
}

static void CanMonitor_CaptureSnapshot(void)
{
    unsigned short slot;
    unsigned short offset;
    unsigned char byteIndex;
    unsigned long mask;
    unsigned long addr;

    offset = 0;
    for(slot = 0; slot < gCanMonitorTableCount; slot++)
    {
        addr = gCanMonitorTableAddr[slot];
        /* Mask interrupts for one 1/2/4-byte value only, including unaligned values.
         * Separate slots are sampled in order; this is not an application-wide
         * transaction, nor an atomic 64-bit value split across two slots. */
        mask = __get_PRIMASK();
        __disable_irq();
        for(byteIndex = 0; byteIndex < gCanMonitorTableLen[slot]; byteIndex++)
        {
            gCanMonitorSnapshotData[offset++] = *((volatile unsigned char *)(addr + byteIndex));
        }
        __set_PRIMASK(mask);
    }
}

static void CanMonitor_SendSnapshotFrame(void)
{
    unsigned char tx[8] = {0};
    unsigned char payload;
    unsigned char lane;
    unsigned char block;
    unsigned short offset;
    unsigned char payloadBytes;
    unsigned char headerBytes;

    if(((gCanMonitorOnline == 0) && (gCanMonitorReadOnlySnapshot == 0)) ||
       (gCanMonitorTableConfigured == 0) ||
       (gCanMonitorSnapshotActive == 0) ||
       (gCanMonitorSnapshotCredits == 0) ||
       (gCanMonitorSnapshotSendFunc == 0) ||
       (gCanMonitorSnapshotFrames == 0) ||
       (!CanMonitor_SnapshotCanIdle()))
    {
        return;
    }

    if(gCanMonitorSnapshotFrame == 0)
    {
        CanMonitor_CaptureSnapshot();
    }
    lane = (unsigned char)(gCanMonitorSnapshotFrame & 0x03);
    block = (unsigned char)(gCanMonitorSnapshotFrame >> 2);
    tx[0] = gCanMonitorReadOnlySnapshot ? gCanMonitorReadOnlyToken : gCanMonitorTableGeneration;
    tx[1] = (unsigned char)(((gCanMonitorSnapshotCycle & 3) << 6) | (block & 0x3f));
    payloadBytes = gCanMonitorTableProtocol == 3 ? 5 : MON_SNAPSHOT_PAYLOAD_BYTES;
    headerBytes = gCanMonitorTableProtocol == 3 ? 3 : 2;
    if(gCanMonitorTableProtocol == 3) tx[2] = (unsigned char)(block >> 6);
    offset = (unsigned short)(gCanMonitorSnapshotFrame * payloadBytes);
    for(payload = 0; payload < payloadBytes; payload++)
    {
        if(offset < gCanMonitorSnapshotBytes)
        {
            tx[headerBytes + payload] = gCanMonitorSnapshotData[offset++];
        }
    }

    gCanMonitorSnapshotSendFunc(MON_SNAPSHOT_BASE_ID + lane, tx, 8);
    gCanMonitorSnapshotCredits--;
    gCanMonitorSnapshotFrame++;
    if(gCanMonitorSnapshotFrame >= gCanMonitorSnapshotFrames)
    {
        gCanMonitorSnapshotFrame = 0;
        gCanMonitorSnapshotCycle = (unsigned char)((gCanMonitorSnapshotCycle + 1) & 0x03);
    }
}

static unsigned char CanMonitor_RegisterIdInTable(
    unsigned long table[2][ID_RCV_NUM], unsigned long canId, unsigned int *cachedSlot)
{
    unsigned int i;

    if(*cachedSlot < ID_RCV_NUM && table[0][*cachedSlot] == canId) return 1;

    for(i = 0; i < ID_RCV_NUM; i++)
    {
        if(table[0][i] == canId)
        {
            *cachedSlot = i;
            return 1;
        }
    }

    for(i = 0; i < ID_RCV_NUM; i++)
    {
        if(table[0][i] == 0)
        {
            table[0][i] = canId;
            table[1][i] = 2000;
            *cachedSlot = i;
            return 1;
        }
    }

    return 0;
}

static unsigned char CanMonitor_RegisterTable(
    unsigned long table[2][ID_RCV_NUM], unsigned int slots[3])
{
    unsigned char ok;

    ok = CanMonitor_RegisterIdInTable(table, MON_REQ_ID, &slots[0]);
    if(!CanMonitor_RegisterIdInTable(table, MON_TABLE_ID, &slots[1]))
    {
        ok = 0;
    }
    if(!CanMonitor_RegisterIdInTable(table, MON_GPS_BOOT_REQ_ID, &slots[2]))
    {
        ok = 0;
    }

    return ok;
}

unsigned char CanMonitor_Register(void)
{
    unsigned char ok;

    /* Business initialization may rebuild the receive tables after monitoring starts. */
    gCanMonitorCan1Registered = CanMonitor_RegisterTable(gRcvCanID, gCanMonitorCan1Slots);
    ok = gCanMonitorCan1Registered;

#if CAN_MONITOR_ENABLE_CAN2
    gCanMonitorCan2Registered = CanMonitor_RegisterTable(gRcvCan2ID, gCanMonitorCan2Slots);
    if(gCanMonitorCan2Registered)
    {
        ok = 1;
    }
#endif

    return ok;
}

static unsigned char CanMonitor_IsSessionFrame(unsigned char *rx)
{
    if(rx[7] != CanMonitor_CheckSum(rx, 7))
    {
        return 0;
    }

    if((rx[2] != 'K') || (rx[3] != 'X') || (rx[4] != 'M') || (rx[5] != 'O') || (rx[6] != 'N'))
    {
        return 0;
    }

    return 1;
}

static void CanMonitor_SystemReset(void)
{
    volatile unsigned long delay;

    for(delay = 0; delay < 800000UL; delay++)
    {
    }

    *((volatile unsigned long *)0xE000ED0C) = 0x05FA0004UL;

    while(1)
    {
    }
}

static void CanMonitor_RequestDelayedReset(
    CanMonitor_SendFunc sendFunc,
    unsigned long ackId,
    unsigned char *ack,
    unsigned char ackLen)
{
    unsigned char i;

    if(gCanMonitorResetPending != 0)
    {
        return;
    }

    if(ackLen > 8)
    {
        ackLen = 8;
    }

    for(i = 0; i < ackLen; i++)
    {
        gCanMonitorResetAck[i] = ack[i];
    }

    gCanMonitorResetPending = 1;
    gCanMonitorResetAckQueued = 0;
    gCanMonitorResetAckLen = ackLen;
    gCanMonitorResetTicks = MON_RESET_DELAY_TICKS;
    gCanMonitorResetWaitPolls = 0;
    gCanMonitorResetAckId = ackId;
    gCanMonitorResetSendFunc = sendFunc;
}

static unsigned char CanMonitor_ServiceDelayedReset(void)
{
    if(gCanMonitorResetPending == 0)
    {
        return 0;
    }

    if(gCanMonitorResetWaitPolls < MON_RESET_MAX_WAIT_POLLS)
    {
        gCanMonitorResetWaitPolls++;
    }

    if(gCanMonitorResetAckQueued == 0)
    {
        if(CanMonitor_ResetCanQueueHasFree())
        {
            gCanMonitorResetSendFunc(
                gCanMonitorResetAckId,
                gCanMonitorResetAck,
                (char)gCanMonitorResetAckLen);
            gCanMonitorResetAckQueued = 1;
        }

        if(gCanMonitorResetWaitPolls >= MON_RESET_MAX_WAIT_POLLS)
        {
            CanMonitor_SystemReset();
        }
        return 1;
    }

    if(!CanMonitor_ResetCanQueueIdle())
    {
        if(gCanMonitorResetWaitPolls >= MON_RESET_MAX_WAIT_POLLS)
        {
            CanMonitor_SystemReset();
        }
        return 1;
    }

    if(gCanMonitorResetTicks > 0)
    {
        gCanMonitorResetTicks--;
        return 1;
    }

    CanMonitor_SystemReset();
    return 1;
}

static void CanMonitor_HandleGpsBootRequest(unsigned char *rx, CanMonitor_SendFunc sendFunc)
{
    unsigned char tx[8] = {0};

    if(gCanMonitorResetPending != 0)
    {
        return;
    }

    if((rx[0] != 0xA5) || (rx[1] != 0x5A))
    {
        return;
    }

    tx[0] = 0xA5;
    tx[1] = 0x5A;
    CanMonitor_RequestDelayedReset(sendFunc, MON_GPS_BOOT_ACK_ID, tx, 2);
}

void CanMonitor_Trace(unsigned short traceId)
{
    if(gCanMonitorOnline != 0)
    {
        gCanMonitorTraceId = traceId;
    }
}

unsigned char CanMonitor_BusinessGate(void)
{
    CanMonitor_ApplyForces();

    if(gCanMonitorRunMode == MON_RUN_NORMAL)
    {
        return 1;
    }

    if(gCanMonitorStepPending != 0)
    {
        gCanMonitorStepPending = 0;
        return 1;
    }

    return 0;
}

#if defined(__CC_ARM)
__weak
#elif defined(__GNUC__)
__attribute__((weak))
#endif
unsigned char UartBridge_HandleRole(unsigned char *rx, unsigned char *tx)
{
    (void)rx; (void)tx;
    return 0;
}

void CanMonitor_Handle(unsigned char *rx, CanMonitor_SendFunc sendFunc)
{
    unsigned char tx[8] = {0};
    unsigned long addr;
    unsigned short value = 0;
    unsigned char len;
    unsigned char status = 0;
    unsigned char command;

    if(rx[0] == 0xB5U)
    {
        if(rx[7] == CanMonitor_CheckSum(rx, 7))
        {
            status = UartBridge_HandleRole(rx, tx);
            if(status == 2U) gCanMonitorRoleSendFunc = sendFunc;
            else if(status == 1U)
            {
                tx[7] = CanMonitor_CheckSum(tx, 7);
                sendFunc(MON_ACK_ID, tx, 8);
            }
        }
        return;
    }

    /* Single-frame, naturally aligned RAM writes. CAN supplies the frame CRC.
     * Address: bit 15 selects AHB/local RAM, bits 0..14 are the bank offset.
     * No OPEN/CLOSE: writing must preserve business pause/force/trace state. */
    if((rx[0] == MON_CMD_NATIVE_WRITE1) || (rx[0] == MON_CMD_NATIVE_WRITE2) ||
       (rx[0] == MON_CMD_NATIVE_WRITE4))
    {
        unsigned long word;
        unsigned short packed = (unsigned short)(rx[2] | ((unsigned short)rx[3] << 8));
        len = (rx[0] == MON_CMD_NATIVE_WRITE1) ? 1 : ((rx[0] == MON_CMD_NATIVE_WRITE2) ? 2 : 4);
        addr = ((packed & 0x8000) ? 0x2007C000UL : 0x10000000UL) + (packed & 0x7FFF);
        if(!CanMonitor_IsRamAddr(addr, len) || (addr & (len - 1)))
        {
            status = 2;
        }
        else
        {
            word = (unsigned long)rx[4] | ((unsigned long)rx[5] << 8) |
                   ((unsigned long)rx[6] << 16) | ((unsigned long)rx[7] << 24);
            if(len == 1) *(volatile unsigned char *)addr = (unsigned char)word;
            else if(len == 2) *(volatile unsigned short *)addr = (unsigned short)word;
            else *(volatile unsigned long *)addr = word;
        }
        tx[0] = MON_ACK_WRITE; tx[1] = rx[1]; tx[2] = status; tx[3] = len;
        tx[4] = rx[0]; tx[5] = rx[2]; tx[6] = rx[3];
        tx[7] = CanMonitor_CheckSum(tx, 7);
        sendFunc(MON_ACK_ID, tx, 8);
        return;
    }

    /* Read-only batch polling never changes business pause/force/trace state.
     * Byte 1 identifies the sample; byte 4 is the first frame of this grant.
     * Credits cannot cross a sample boundary or restart a partial sample. */
    if(rx[0] == MON_CMD_SNAPSHOT_READONLY)
    {
        unsigned short firstFrame;
        firstFrame = (unsigned short)(rx[4] | (gCanMonitorTableProtocol == 3 ? ((unsigned short)(rx[6] & 0x80)) << 1 : 0));
        if((rx[7] == CanMonitor_CheckSum(rx, 7)) &&
           (rx[2] == gCanMonitorTableGeneration) &&
           (rx[3] >= 1) && (rx[3] <= 4) &&
           (rx[5] == 'K') &&
            ((rx[6] & (gCanMonitorTableProtocol == 3 ? 0x7f : 0xff)) == gCanMonitorTableProtocol) &&
           (gCanMonitorTableConfigured != 0))
        {
            if(firstFrame == 0)
            {
                CanMonitor_ResetSnapshotCursor();
                gCanMonitorReadOnlyToken = rx[1];
            }
            if((rx[1] == gCanMonitorReadOnlyToken) &&
               (firstFrame == gCanMonitorSnapshotFrame) &&
               (rx[3] <= (gCanMonitorSnapshotFrames - gCanMonitorSnapshotFrame)))
            {
                gCanMonitorReadOnlySnapshot = 1;
                gCanMonitorSnapshotActive = 1;
                gCanMonitorSnapshotCredits = rx[3];
                gCanMonitorSnapshotSendFunc = sendFunc;
            }
        }
        return;
    }

    if(rx[0] == MON_CMD_SNAPSHOT_POLL)
    {
        if((rx[7] == CanMonitor_CheckSum(rx, 7)) &&
           (rx[2] == gCanMonitorTableGeneration) &&
           (rx[4] == 'K') &&
           (rx[5] == 'X') &&
           (rx[6] == gCanMonitorTableProtocol) &&
           (gCanMonitorOnline != 0) &&
           (gCanMonitorTableConfigured != 0))
        {
            gCanMonitorSnapshotCredits = rx[3];
            if(gCanMonitorSnapshotCredits > 4)
            {
                gCanMonitorSnapshotCredits = 4;
            }
            gCanMonitorSnapshotSendFunc = sendFunc;
        }
        return;
    }

    if((rx[0] == MON_CMD_TABLE_BEGIN) || (rx[0] == MON_CMD_TABLE_COMMIT))
    {
        CanMonitor_HandleTableControl(rx, sendFunc);
        return;
    }

    if(rx[0] == MON_CMD_OPEN)
    {
        if(CanMonitor_IsSessionFrame(rx))
        {
            gCanMonitorReadOnlySnapshot = 0;
            gCanMonitorOnline = MON_ONLINE_WINDOW;
            gCanMonitorRunMode = MON_RUN_NORMAL;
            gCanMonitorStepPending = 0;
            gCanMonitorSnapshotSendFunc = sendFunc;
            if(gCanMonitorTableConfigured)
            {
                gCanMonitorSnapshotActive = 1;
                gCanMonitorSnapshotCredits = 0;
                CanMonitor_ResetSnapshotCursor();
            }
        }
        return;
    }

    if(rx[0] == MON_CMD_CLOSE)
    {
        if(CanMonitor_IsSessionFrame(rx))
        {
            gCanMonitorReadOnlySnapshot = 0;
            gCanMonitorOnline = 0;
            gCanMonitorRunMode = MON_RUN_NORMAL;
            gCanMonitorStepPending = 0;
            gCanMonitorSnapshotActive = 0;
            gCanMonitorSnapshotCredits = 0;
        }
        return;
    }

    if(rx[0] == MON_CMD_REBOOT)
    {
        if(CanMonitor_IsSessionFrame(rx))
        {
            tx[0] = MON_ACK_REBOOT;
            tx[1] = rx[1];
            tx[2] = 0;
            tx[3] = 0;
            tx[4] = 0;
            tx[5] = 0;
            tx[6] = 0;
            tx[7] = CanMonitor_CheckSum(tx, 7);
            CanMonitor_RequestDelayedReset(sendFunc, MON_ACK_ID, tx, 8);
        }
        return;
    }

    if(rx[0] == MON_CMD_TRACE)
    {
        if(CanMonitor_IsSessionFrame(rx))
        {
            tx[0] = MON_ACK_TRACE;
            tx[1] = rx[1];
            tx[2] = gCanMonitorTraceId & 0xff;
            tx[3] = gCanMonitorTraceId >> 8;
            tx[4] = 0;
            tx[5] = 0;
            tx[6] = 0;
            tx[7] = CanMonitor_CheckSum(tx, 7);
            sendFunc(MON_ACK_ID, tx, 8);
        }
        return;
    }

    if(rx[0] == MON_CMD_INFO)
    {
        if(CanMonitor_IsSessionFrame(rx))
        {
            tx[0] = MON_ACK_INFO;
            tx[1] = rx[1];
            tx[2] = CAN_MONITOR_AGENT_VERSION & 0xff;
            tx[3] = (CAN_MONITOR_AGENT_VERSION >> 8) & 0xff;
            tx[4] = (CAN_MONITOR_AGENT_VERSION >> 16) & 0xff;
            tx[5] = (CAN_MONITOR_AGENT_VERSION >> 24) & 0xff;
            tx[6] = MON_SNAPSHOT_PROTOCOL_VERSION | 0xC0 | ((CAN_MONITOR_RAM_PROFILE & 3) << 4);
            tx[7] = CanMonitor_CheckSum(tx, 7);
            sendFunc(MON_ACK_ID, tx, 8);
        }
        return;
    }

    if((rx[0] == MON_CMD_WRITE1) || (rx[0] == MON_CMD_WRITE2) ||
       (rx[0] == MON_CMD_FORCE1) || (rx[0] == MON_CMD_FORCE2) ||
       (rx[0] == MON_CMD_RELEASE))
    {
        command = rx[0];
        addr  = ((unsigned long)rx[2]);
        addr |= ((unsigned long)rx[3]) << 8;
        addr |= ((unsigned long)rx[4]) << 16;
        addr |= ((unsigned long)rx[5]) << 24;
        value = (unsigned short)(((unsigned short)rx[6]) | (((unsigned short)rx[7]) << 8));

        if((command == MON_CMD_WRITE1) || (command == MON_CMD_FORCE1))
        {
            len = 1;
        }
        else
        {
            len = 2;
        }

        if(gCanMonitorOnline == 0)
        {
            status = 4;
        }
        else if(command == MON_CMD_RELEASE)
        {
            status = CanMonitor_ReleaseForce(addr);
            len = 0;
        }
        else if((command == MON_CMD_FORCE1) || (command == MON_CMD_FORCE2))
        {
            status = CanMonitor_SetForce(addr, len, value);
        }
        else
        {
            status = CanMonitor_WriteMemory(addr, len, value);
        }

        CanMonitor_SendWriteAck(sendFunc, rx[1], status, len, command);
        return;
    }

    if(rx[0] == MON_CMD_CONTROL)
    {
        if(CanMonitor_IsRuntimeControlFrame(rx))
        {
            if(rx[6] == MON_RUN_NORMAL)
            {
                gCanMonitorRunMode = MON_RUN_NORMAL;
                gCanMonitorStepPending = 0;
                status = 0;
            }
            else if(rx[6] == MON_RUN_PAUSE)
            {
                gCanMonitorRunMode = MON_RUN_PAUSE;
                gCanMonitorStepPending = 0;
                status = 0;
            }
            else if(rx[6] == MON_RUN_STEP)
            {
                gCanMonitorRunMode = MON_RUN_PAUSE;
                gCanMonitorStepPending = 1;
                status = 0;
            }
            else
            {
                status = 2;
            }

            CanMonitor_SendControlAck(sendFunc, rx[1], status, rx[6]);
        }
        return;
    }

    if(rx[0] != MON_CMD_READ)
    {
        return;
    }

    if(rx[7] != CanMonitor_CheckSum(rx, 7))
    {
        return;
    }

    addr  = ((unsigned long)rx[2]);
    addr |= ((unsigned long)rx[3]) << 8;
    addr |= ((unsigned long)rx[4]) << 16;
    addr |= ((unsigned long)rx[5]) << 24;
    len = rx[6];

    if((len != 1) && (len != 2))
    {
        status = 2;
    }
    else if(!CanMonitor_IsRamAddr(addr, len))
    {
        status = 1;
    }
    else if(len == 1)
    {
        value = *((volatile unsigned char *)addr);
    }
    else
    {
        value = *((volatile unsigned short *)addr);
    }

    tx[0] = MON_ACK_READ;
    tx[1] = rx[1];
    tx[2] = len;
    tx[3] = status;
    tx[4] = value & 0xff;
    tx[5] = value >> 8;
    tx[6] = (unsigned char)(addr ^ (addr >> 8) ^ (addr >> 16) ^ (addr >> 24));
    tx[7] = CanMonitor_CheckSum(tx, 7);

    sendFunc(MON_ACK_ID, tx, 8);
}

static unsigned char CanMonitor_IsRepeatedRx(unsigned char *rx, unsigned char channel)
{
    unsigned char i;

    if(channel >= 4)
    {
        channel = 0;
    }

    if(!gCanMonitorLastRxValid[channel])
    {
        gCanMonitorLastRxValid[channel] = 1;
        for(i=0; i<8; i++)
        {
            gCanMonitorLastRx[channel][i] = rx[i];
        }
        return 0;
    }

    for(i=0; i<8; i++)
    {
        if(gCanMonitorLastRx[channel][i] != rx[i])
        {
            break;
        }
    }

    if(i >= 8)
    {
        return 1;
    }

    for(i=0; i<8; i++)
    {
        gCanMonitorLastRx[channel][i] = rx[i];
    }
    return 0;
}

void CanMonitor_Process(void)
{
    unsigned char rdCan;
    unsigned char handled;

    handled = 0;

#if CAN_MONITOR_CAN1_SEND_STYLE == CAN_MONITOR_SEND_MAILBOX
    CanMonitor_ServiceMailboxTx();
#endif
    if(CanMonitor_ServiceDelayedReset())
    {
        return;
    }

#if CAN_MONITOR_CAN1_SEND_STYLE == CAN_MONITOR_SEND_MAILBOX
    /* Keep pending replies and RX requests intact while the hardware cannot accept a frame. */
    if(gCanMonitorMailboxCount != 0) return;
#endif
    if(gCanMonitorRoleSendFunc)
    {
        unsigned char tx[8], ready = CanMonitor_Can1TxHasFree();
#if CAN_MONITOR_ENABLE_CAN2
        if(gCanMonitorRoleSendFunc == CAN2_SendXLen)
            ready = CanMonitor_TxQueueHasFree(MsgBuf_TX2);
#endif
        /* Preserve the completed reply while its original TX queue is full. */
        if(ready && UartBridge_RoleReply(tx))
        {
            tx[7] = CanMonitor_CheckSum(tx, 7);
            gCanMonitorRoleSendFunc(MON_ACK_ID, tx, 8);
            gCanMonitorRoleSendFunc = 0;
        }
    }
    CanMonitor_ApplyForces();

    gCanMonitorRegistered = CanMonitor_Register();
    if(!gCanMonitorRegistered)
    {
        return;
    }

    if(gCanMonitorCan1Registered)
    {
        rdCan = CAN1_Get_Data(MON_GPS_BOOT_REQ_ID);
        if(rdCan < ID_RCV_NUM)
        {
            CanMonitor_HandleGpsBootRequest(CAN1_RBuf, CanMonitor_SendCan1);
            handled = 1;
        }

        /* Do not consume a request when its reply would be dropped by a full TX queue. */
        if(CanMonitor_Can1TxHasFree())
        {
            rdCan = CAN1_Get_Data(MON_REQ_ID);
            if(rdCan < ID_RCV_NUM && !CanMonitor_IsRepeatedRx(CAN1_RBuf, 0))
            {
                CanMonitor_Handle(CAN1_RBuf, CanMonitor_SendCan1);
                handled = 1;
            }
        }

        if(CanMonitor_Can1TxHasFree())
        {
            rdCan = CAN1_Get_Data(MON_TABLE_ID);
            if(rdCan < ID_RCV_NUM && !CanMonitor_IsRepeatedRx(CAN1_RBuf, 1))
            {
                CanMonitor_HandleTableEntry(CAN1_RBuf, CanMonitor_SendCan1);
                handled = 1;
            }
        }
    }

#if CAN_MONITOR_ENABLE_CAN2
    if(gCanMonitorCan2Registered)
    {
        rdCan = CAN2_Get_Data(MON_GPS_BOOT_REQ_ID);
        if(rdCan < ID_RCV_NUM)
        {
            CanMonitor_HandleGpsBootRequest(CAN2_RBuf, CAN2_SendXLen);
            handled = 1;
        }

        if(CanMonitor_TxQueueHasFree(MsgBuf_TX2))
        {
            rdCan = CAN2_Get_Data(MON_REQ_ID);
            if(rdCan < ID_RCV_NUM && !CanMonitor_IsRepeatedRx(CAN2_RBuf, 2))
            {
                CanMonitor_Handle(CAN2_RBuf, CAN2_SendXLen);
                handled = 1;
            }
        }

        if(CanMonitor_TxQueueHasFree(MsgBuf_TX2))
        {
            rdCan = CAN2_Get_Data(MON_TABLE_ID);
            if(rdCan < ID_RCV_NUM && !CanMonitor_IsRepeatedRx(CAN2_RBuf, 3))
            {
                CanMonitor_HandleTableEntry(CAN2_RBuf, CAN2_SendXLen);
                handled = 1;
            }
        }
    }

#endif

    if(!handled)
    {
        CanMonitor_SendSnapshotFrame();
    }
}
