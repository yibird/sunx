# 无服务器生成、YAML 导出与 CLI

`@sunxjs/openapi` 可以在**不创建 DI 容器、不启动 HTTP 服务器、也不加载 `@sunxjs/transform` preload** 的条件下直接导出静态 OpenAPI JSON / YAML 文件，非常适合 CI 流水线生成客户端 SDK 或检测 API 契约破坏性变更。

---

## 1. 编程式离线生成（`generateDocument` / `generateDocumentAsync` / `toYaml`）

```ts
import { generateDocument, generateDocumentAsync, toYaml } from "@sunxjs/openapi";
import { UsersModule } from "./modules/users/module.ts";
import { OrdersModule } from "./modules/orders/module.ts";
import { ExternalGatewayDocs } from "./external-docs.ts";

// ① 同步生成（不含异步 contribute 时，零微任务开销）
const syncOut = generateDocument({
  title: "Commerce API",
  version: "1.4.0",
  prefix: "/api/v1",
  modules: [UsersModule, OrdersModule], // 默认递归扫描嵌套 imports
});

// ② 异步生成（支持异步 DocumentSource 或工厂贡献者）
const { document, warnings } = await generateDocumentAsync({
  title: "Commerce API",
  version: "1.4.0",
  prefix: "/api/v1",
  modules: [UsersModule, OrdersModule],
  specVersion: "3.2.0",
  tagGroups: [{ name: "核心业务", tags: ["Users", "Orders"] }],
  contribute: [new ExternalGatewayDocs()],
});

for (const w of warnings) {
  console.warn("OpenAPI warning:", w);
}

// 写出 JSON 与零依赖块状 YAML 1.2
await Bun.write("dist/openapi.json", JSON.stringify(document, null, 2));
await Bun.write("dist/openapi.yaml", toYaml(document));
```

---

## 2. 独立 CLI：`sunx-openapi`

### 编写配置文件（`src/openapi.config.ts`）

配置文件默认读取具名导出 `openapi` 或 `default`（也支持导出同步/异步工厂函数返回配置对象）：

```ts
import type { GenerateDocumentOptions } from "@sunxjs/openapi";
import { OrdersModule, UsersModule } from "./modules/index.ts";

export const openapi = {
  title: "Commerce API",
  version: "1.4.0",
  prefix: "/api/v1",
  modules: [UsersModule, OrdersModule],
  securitySchemes: {
    bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
  },
  security: [{ bearer: [] }],
} satisfies GenerateDocumentOptions;
```

### CLI 参数参考

| 参数 | 说明 |
|---|---|
| `<entry>` | 配置文件路径（支持 `.ts` / `.js` / `.mjs`） |
| `--out <path>` | 输出文件路径（默认 `./openapi.json`；扩展名为 `.yaml`/`.yml` 时自动输出 YAML） |
| `--stdout` | 直接将生成结果打印到标准输出，不写磁盘（适合配合管道或 `git diff`） |
| `--format <json\|yaml>` | 显式指定输出格式（简写 `--json` / `--yaml`） |
| `--export <name>` | 指定配置文件中的自定义导出名（默认依次查找 `openapi`、`default`） |

### 常用命令示例

```bash
# 1. 默认输出 ./openapi.json
bunx sunx-openapi ./src/openapi.config.ts

# 2. 根据扩展名自动输出 YAML
bunx sunx-openapi ./src/openapi.config.ts --out docs/openapi.yaml

# 3. 输出 YAML 到 stdout（CI 契约比对）
bunx sunx-openapi ./src/openapi.config.ts --stdout --yaml

# 4. 指定自定义命名导出
bunx sunx-openapi ./src/openapi.config.ts --export=publicApi --format json --out dist/public.json
```

---

## 3. 错误类参考（`OpenApiError`）

| 错误类 | 触发场景 |
|---|---|
| `OpenApiError` | 通用 OpenAPI 运行时错误基类 |
| `OpenApiDefinitionError` | `title`/`version` 为空、非法 `prefix`/挂载路径、文档路由与业务路由冲突、未声明的 `@ApiSecurity` 方案、3.2 Tag 分组成环或 `204` 响应声明 `schema` |
