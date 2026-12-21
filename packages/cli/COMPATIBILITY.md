# @sunxjs/cli 兼容性说明

**状态：pre-1.0。当前不承诺 semver。**

## 公共入口

- 可执行命令：`sunx`（映射至 `./dist/src/cli.js`，可通过 `bunx @sunxjs/cli <cmd>` 或项目内 `sunx <cmd>` 调用）。
- 编程入口：`packages/cli/index.ts`（无默认导出 `default`），导出清单由 `test/public-api.test.ts` 固定。

## 运行时与依赖约束

- 运行时基线为 Bun 1.5.0+。
- **零运行时依赖**：`dependencies` 为空，确保 `bunx @sunxjs/cli new ...` 快速下载执行。

## 安全与副作用保证

- `new` 拒绝覆盖非空目标目录；`git init` 或依赖安装失败时保留已生成文件并打印后续手动命令。
- `generate` 先完成全部路径边界校验与冲突检查再写入文件，不会覆盖已有文件；修改 `src/app.module.ts` 时仅做安全文本插入，结构不明确时回退为提示手动注册。
- `build --minify` 固定保留类名与标识符（`identifiers: false`），避免破坏 DI 诊断与装饰器元数据。
- `build` 仅清空默认输出目录 `dist`，不会清空自定义 `--outdir` 或 `--compile` 输出目录。

## 错误契约

所有 CLI 错误继承自 `CliError`（`CliUsageError`、`CliConfigError`、`CliScaffoldError`），`name` 保持类名（`this.name = new.target.name`）。
