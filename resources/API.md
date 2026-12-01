# CAN 变量监控 本地 API

用于在固件运行时通过 CAN 总线读取变量值（只读）。适合让 AI 或外部脚本做调试、定位问题。

## 启用

1. 设置中打开 `canMonitor.apiEnabled`（默认关闭，只监听 `127.0.0.1`）
2. 需要重启窗口生效
3. 输出面板出现 `本地 API 已启动: http://127.0.0.1:8760/` 即成功
4. 端口可用 `canMonitor.apiPort` 修改（默认 8760）

## 接口一览

基址：`http://127.0.0.1:8760`

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 接口自描述（JSON） |
| GET | `/api/status` | 连接状态、监视列表、当前值、变更序号 |
| POST | `/api/connect` | 连接目标（使用当前工程 AXF） |
| POST | `/api/disconnect` | 断开目标 |
| GET | `/api/read?expr=a&expr=b` | 读取任意表达式，不要求加入监视列表 |
| POST | `/api/read` | 批量读取，body：`{"expressions":["a","b"]}` |
| GET | `/api/watch` | 查看监视列表与当前值 |
| POST | `/api/watch` | 整体替换监视列表 |
| POST | `/api/watch/add` | 追加监视项 |
| POST | `/api/watch/remove` | 移除监视项 |
| GET | `/api/changes?since=0&timeoutMs=20000` | 长轮询等待变化，返回 `seq` 大于 `since` 的变更 |

## 典型调试流程

```bash
# 1. 看状态
curl -s http://127.0.0.1:8760/api/status

# 2. 未连接则连接
curl -s -X POST http://127.0.0.1:8760/api/connect

# 3. 单次读取
curl -s "http://127.0.0.1:8760/api/read?expr=gSysInfo[0].vBps&expr=key[0]"

# 4. 持续观察：先加入监视列表
curl -s -X POST -H "Content-Type: application/json" \
  -d "{\"expressions\":[\"key[0]\",\"key[1]\"]}" \
  http://127.0.0.1:8760/api/watch/add

# 5. 长轮询拿增量（把返回的 seq 作为下一次的 since）
curl -s "http://127.0.0.1:8760/api/changes?since=0&timeoutMs=20000"
```

`/api/changes` 返回：

```json
{
  "seq": 12,
  "changes": [
    { "seq": 11, "expression": "key[2]", "from": "'.' (0)", "to": "'.' (1)", "time": 1796092990886 }
  ]
}
```

## 注意事项

- 表达式用 C 语法，与 AXF 符号一致，如 `key[0]`、`gSysInfo[0].vBps`
- 返回值均为字符串；字符型显示为 `'A' (65)`，不可打印字符为 `'.' (0)`
- `/api/changes` 只统计监视列表里的变量，必须先加入监视列表再轮询
- 同一变量连续变化会产生多条记录；用返回的 `seq` 做增量，避免重复处理
- 提示“未找到变量”通常是 AXF 未重新编译或变量被优化掉
- 只读，不修改目标内存；接口只监听本机，不能从其他机器访问

## 扩展调用方式

其他扩展也可以直接调用：

```ts
const ext = vscode.extensions.getExtension('kangxu.can-bus-monitor');
await ext?.activate();
const api = ext?.exports as {
  status(): unknown;
  read(expressions: string | string[]): Promise<unknown>;
  watch(expressions: string[]): Promise<void>;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
};
console.log(api.status());
```
