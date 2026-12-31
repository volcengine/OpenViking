# Compile

## 确认任务

- 对已保存的任务，使用 `ov compile list` 和 `ov compile get "$name"`，复用已保存的输入。若匹配多项，请用户选择。查看任务或产出不需要启动运行。
- 要保存新任务，先确认名称、来源目录、输出目录和编译技能 URI（服务端执行的编译方案）。通过只读的目录列表核对路径。生成 Wiki 时，检查 `viking://system/compile/example-skills/llm-wiki/SKILL.md` 是否可用。只有用户提出调度需求时才询问时间安排。
- 有多个来源时，重复使用 `--from`。输出目录必须与各个来源目录分开，既不能相同，也不能互为父子目录。
- 将缺失或有歧义的信息合并为一个问题，不重复询问已知项。优先使用宿主提供的提问卡片，否则在对话中询问。得到答复前不要写入或运行任何任务。用户取消时就停止。

只需用技能编译一次时，执行 `ov compile --from "$source" --to "$target" --skill "$skill"`。它会立即开始，不创建具名任务，也不计入已保存任务的运行历史。

## 编译规则

以当前用户的规则根目录为目标。提供 `--instruction`、一个或多个指向现有资源的 `--from` URI，或同时提供两者。不传 `--skill`、`--args`、`--compile-name` 和 `--idempotency-key`。

```sh
ov compile --to viking://~/memories/rules --instruction "Confirm before deleting files."
```

重试前用 `ov task status "$task_id"` 查看状态。每次受理提交都会创建一个独立任务。

## 保存或更新

```sh
ov compile create --compile-name "$name" --from "$source" --to "$target" --skill "$skill"
```

后续命令使用返回的 `compile_name`。若要在创建时设置每天 UTC 10:00 运行，添加 `--args '{"auto_update":true,"update_schedule":{"frequency":"daily","hour":10,"minute":0}}'`。时区不明确时先确认，并将当地时间及星期几换算为 UTC。定时运行要求服务端启用调度器。

更新已有任务时，只更改用户要求的字段。用 `ov compile update "$name" --instruction "$text"` 更改编译指令。要设置与上例相同的调度时间，执行：

```sh
ov compile update "$name" --auto-update true \
  --update-schedule '{"frequency":"daily","hour":10,"minute":0}'
```
按小时间隔调度时改用 `{"frequency":"hourly","interval_hours":5,"minute":15}`（间隔 1–23 小时，`minute` 可选）。

使用 `--auto-update false` 暂停。恢复时，同时传入 `--auto-update true` 和指定 UTC 调度时间的 `--update-schedule`。新的 `--from` 会替换所有来源，更改 `--to` 会重置增量基线，`--args` 会替换本次提供的顶层键。要移除 `args` 中已保存的键，使用 `--unset-arg <key>`。遇到修订冲突时，重新读取配置并检查此间的变更，再决定是否重试。更新后核对保存的配置。保存和更新都不会立即发起运行。

## 运行并核验已保存的任务

只在用户要求时提交运行。每次有意发起新的运行时都生成新的 UUID。

```sh
key=$(uuidgen)
ov compile --compile-name "$name" --idempotency-key "$key"
```

超时后重试时，使用相同的键、身份和参数。若键已丢失，再次提交前先查看历史。用 `ov task status "$task_id"` 或宿主提供的任务工具检查进度。任务 ID 只能证明已提交。

```sh
ov compile runs list "$name"
ov compile runs get "$name" "$task_id"
ov compile runs outputs "$name" "$task_id"
```

从历史记录中选择用户指定的那次运行。列举运行记录和输出时，如需更多结果，将 `next_cursor` 传给 `--cursor` 继续翻页。报告运行状态和实际发生变更的 URI。若 `result.completion_status` 为 `noop`，报告 `meta.noop_reason` 并说明没有生成新输出。
