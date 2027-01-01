# Privacy 凭证

没有 `ov` 时，只有宿主支持使用已有的密封引用，才能复用它。如果无法查询或保存凭证，直接说明。切勿通过读取 Privacy 文件来获取秘密值。

## 查找并使用字段

需要字段引用时，直接执行 `reference`。若不知道目标或字段名，用 `tree --references` 查找。如果无法获得引用，说明情况，不要打开底层文件或读取字段值。

```sh
ov privacy tree --category credential --references
ov -o json privacy reference credential "$target" "$field"
```

使用 OpenViking 返回的完整 `{{ov_privacy:...}}` 引用。要让受信任的命令使用字段而不显示其值，通过 `--env` 传入引用。例如，查询当前通过身份验证的 GitHub 用户：

```sh
OPENVIKING_PRIVACY_RUN_STRICT=1 ov privacy run --env GH_TOKEN="$reference" -- gh api user
```

子进程可获取秘密值，CLI 会遮蔽标准输出和标准错误中与之匹配的值。切勿用 `resolve`、`get`、`version` 或 `activate` 查看凭证，这些命令可能输出明文。

如果用户明确要求查看某个公开的非敏感值，`ov privacy resolve "$reference"` 仅返回该字段。只有确定字段可以安全展示时才执行；不能确定就保留引用。

## 更新指定字段

使用 `--field` 并提供当前用户 `credential` 或 `auto` 类别中某个字段的完整引用。可重复使用 `--field` 合并多个字段。不要直接传入秘密值，也不要用裸 URI 作为值。若缺少引用，请用户私下保存凭证。

```sh
ov privacy upsert credential "$target" --field "${field:?}=${reference:?}" >/dev/null &&
  ov privacy reference credential "$target" "$field"
```

后续使用目标字段的引用。服务端复制后可能移除临时的 `auto` 来源。不要单独使用 `--values-json` 或 `--values-file` 做局部更新，因为它们会替换整个目标。不使用引用的写操作可能输出已有的秘密值。
