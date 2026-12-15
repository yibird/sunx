# @sunxjs/openapi examples

- `basic.ts`：`OpenApiModule.forRoot`、HTTP Controller、`/openapi.json` 文档和 warnings 读取。

从仓库根目录运行：

```sh
bun --cwd packages/open-api example
```

示例使用 `@Injectable()` 声明无参构造元数据，不需要 `@sunxjs/transform/preload`。启动后访问：

```sh
curl http://localhost:3000/users
curl http://localhost:3000/openapi.json
```

示例没有配置文档 UI renderer，因此只提供 JSON。需要 `/docs` 页面时，按 `@sunxjs/openapi` README 选择 Scalar 或 Swagger renderer。
