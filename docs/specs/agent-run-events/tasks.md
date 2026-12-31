# 任务

Spec ID：`SPEC-agent-run-events`

- [x] T1 模式判定和续期（design §1）· AC-1、AC-11
- [x] T2 取 `run_id` 和不处理消息的收尾（design §2）· AC-2、AC-3、AC-5
- [x] T3 续段延迟申请（design §3）· AC-4
- [x] T4 上报器：映射、编号、待发队列、发送、续传（design §4）· AC-6、AC-7、AC-8
- [x] T5 回复带 `metadata.run_id`、`selectRun` 不看门（design §5、§6）· AC-9、AC-10
- [x] T6 忽略 `agent_event` 帧、CHANGELOG（design §7）· AC-12
- [x] T7 每条 AC 的测试（design §8）

完成定义：每条要守住的规则有测试（AC-12 只是忽略一种帧，不单独加）；受影响的测试和变异测试在测试机上通过；版本号、SKILL.md、CHANGELOG 按仓库的发版流程在发版时改，本 PR 只写 `[Unreleased]`。
