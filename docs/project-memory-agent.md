# Relay 项目记忆使用约定

可将下面的约定放入使用 Relay 的客户端项目指令或技能。更换对话或客户端时，项目授权与可用工具以当前连接为准。

1. 在设计、接手工作或实施变更前，确定项目，调用 `memory_search`。用业务对象、模块或主题短语检索。读到相关内容时，先核对版本和环境，说明哪些已确认的事实或决定改变了本次做法。不要把已有计划描述成已经实现。
2. 在用户明确纠正方案、作出设计决定、验证工具局限或完成阶段目标时，使用有写权限的连接调用 `memory_capture`，选择 `action=submit` 和 `requestedScope=project`。每次只交一个可独立更新的结论，重试使用相同的幂等键。普通命令、重复记录、无新信息的成功日志都跳过。
3. 说明用户希望达成什么、为什么做出选择、已核实的结果、尚未决定的事项及下次应先检查什么。沿用已有主题名，可通过 `relatedMemoryId` 关联实际检索到的当前项目结论。明确区分 proposed、decided、implemented、verified 和 open。适用版本不明确时留空。
4. 只提交必要摘要和可安全引用的来源，不上传对话原文、原始日志、凭据或内部推理。来源说明是 Agent 的引用，独立验证结果另附可访问的证据 ID。
5. 收到回执仅代表提交成功。可用 `action=status` 配合提交 ID 查审核结果。确实采用过某条正式记忆时才用 `action=reuse` 记录一次。

## 示例

以下为虚构项目。用真实项目标识、实际已确认的决定和稳定的操作键替换样例值。

```json
{
  "action": "submit",
  "requestedScope": "project",
  "projectId": "15",
  "idempotencyKey": "retest-approval-decision-1",
  "topic": "复检审批",
  "module": "样品管理",
  "stage": "decided",
  "title": "每轮复检独立审批",
  "memoryType": "Decision",
  "objective": "保留同一样品每次复检的审批依据",
  "statement": "已决定把审批意见关联到本轮复检记录。尚未实施。",
  "rationale": "只关联原样品会混淆不同轮次",
  "recommendation": "先核对一期复检记录主键和轮次字段",
  "unknowns": ["驳回后是修改本轮还是新开一轮"]
}
```
