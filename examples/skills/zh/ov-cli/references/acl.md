# 共享资源权限

对 `viking://resources/` 下的共享资源，执行 `ov acl get "$uri"`。读取完整 ACL 需要该资源的 `manage` 权限，账号管理员默认拥有此权限。如果 ACL 未启用或访问被拒绝，说明情况并停止操作。区分直接授权、继承授权和最终生效的权限。

为用户或组更改权限时，使用已确认的 ID，例如 `user:bob` 或 `group:editors`。如果 ID 缺失或指代不明，询问确切 ID，等用户答复后再更改权限。

按请求选择以下一种操作：

- **授予或更改一个主体的权限** — `ov acl grant "$uri" --principal user:bob --level read` 替换 Bob 的直接权限级别，保留其他条目。如果 Bob 已有 `write` 或 `manage` 权限，就已满足让他读取的要求。只有明确要求降权时才降低级别。
- **撤销一项直接授权** — `ov acl revoke "$uri" --principal user:bob`。继承、组或通配符授予的权限可能仍然有效。
- **更改继承方式** — `ov acl set "$uri" --acl-mode restricted` 保留直接授权，排除继承权限。若要包含父级授权，使用 `inherit`。
- **替换直接授权列表** — `ov acl set "$uri" --entry user:bob=read --entry group:editors=write` 替换整个直接授权列表。只有明确知道所需的完整列表时才使用。
- **重置权限** — `ov acl rm "$uri"` 清除直接授权并恢复继承，不删除资源。

更改后，再次执行 `ov acl get "$uri"` 核对结果。仅有一条直接 `read` 授权并不能证明用户只有读取权限：组、通配符或管理员身份可能赋予更高权限。若不确定用户是否要求替换授权列表或重置继承，先问清楚再修改。
