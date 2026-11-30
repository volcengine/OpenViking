# 文档静态资源 CORS 发布规范

- 发布入口为 [`docs-tos.yml`](../workflows/docs-tos.yml)。
- VitePress 的 `publicDir: 'images'` 将 `docs/images` 发布到站点根路径，
  例如 `docs/images/agents/image/pi/logo.png` 对应 `/agents/image/pi/logo.png`。
- 上传前使用 TOS 原生 SDK 配置 Bucket CORS：来源 `*`，方法 `GET`、`HEAD`，
  允许请求头 `*`。携带 Origin 的跨域读取应返回
  `Access-Control-Allow-Origin: *`。
- TOS CORS 不支持按对象前缀限定；此读取规则对整个文档 Bucket 生效。
- 新规则放在已有规则之前，确保读取请求优先匹配通配来源；
  保留其他规则，重复部署不重复添加同一规则。
- 通过 SDK 签名请求层读写原始 JSON，不经过 CORS 模型转换或序列化，
  保留已有规则的全部字段，包括 `MaxAgeSeconds: 0` 和 `ResponseVary: false`。
  该请求层为内部接口，CORS 步骤固定使用 `tos==2.9.3`。
- 配置脚本为 [`configure-docs-tos-cors.py`](configure-docs-tos-cors.py)，
  接收 workflow 已有的 `TOS_ACCESS_KEY`、`TOS_SECRET_KEY`、`TOS_REGION`、
  `TOS_BUCKET`、`TOS_ENDPOINT`，并将 S3 endpoint 转换为 TOS 原生 endpoint。
- 部署凭据需要 `tos:GetBucketCORS` 和 `tos:PutBucketCORS` 权限。
  无配置时可创建规则；权限错误或其他服务错误必须上报，不能当作无配置。
- CORS 配置失败纳入 workflow 已有的非阻断失败汇总。
- AWS CLI 保持独立安装；TOS SDK 仅在非阻断的 CORS 步骤安装，
  SDK 安装失败不会跳过原有 AWS CLI 配置或阻断文档及插件资源上传。
- HTTP 边界回归用例位于
  [`test_docs_tos_cors.py`](../../tests/misc/test_docs_tos_cors.py)，
  使用真实 SDK 验证原始 JSON 往返、重复执行、缺省规则及权限错误。
- GitHub Pages 的跨域头由平台提供，此配置只用于 TOS 发布。
- CDN 已缓存的响应可能仍无跨域头，需刷新对应缓存后再验证。
  验证时对资源 URL 发送 `Origin: https://example.com`，检查返回头为 `*`。
