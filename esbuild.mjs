import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');
const context = await esbuild.context({
  entryPoints: ['src/extension.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  outfile: 'dist/extension.js',
  external: ['vscode', 'koffi'],
  alias: {
    // jsonc-parser 的默认入口是 UMD，运行时会用 Node require 找 ./impl/*，打包后必然失败；
    // 指向 ESM 入口后可被完整内联。
    'jsonc-parser': 'jsonc-parser/lib/esm/main.js'
  },
  sourcemap: true,
  logLevel: 'info'
});

if (watch) {
  await context.watch();
} else {
  await context.rebuild();
  await context.dispose();
}
