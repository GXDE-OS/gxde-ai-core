# 官方 provider 的余额与消耗查询

核对日期：2026-12-01。范围包括所有内置 preset，以及已经支持通过兼容协议配置的 OpenAI、Anthropic、Gemini、Mistral 官方端点。

## 显示规则

- 顶部金额/套餐用量只显示官方直连端点的上游查询结果。优先余额，其次上游累计消耗或套餐额度。
- 中转站不自动查询、不在顶部或悬停详情中显示费用。设置窗口仍允许用户主动查询账号用量。
- 没有可用官方结果时只显示上下文窗口指标；不显示“费用未上报”，也不自动用 token 估算补位。
- 余额、金额消耗、套餐百分比是不同数据。余额查询不等于消费查询；额度不换算为货币；余额差额不归入单个会话。
- 本地请求账本及费率估算接口保留，历史记录不删除、不重新计价。

官方身份由 HTTPS 端点的精确 origin 和内置端点清单判断；不使用用户填写的 providerId、账号名、模型名或域名子串作为依据。Z.AI 的 Coding
Plan 与标准按量端点分别处理。Core 的账号列表返回 `billingPolicies`，AI
See 依据其 `official`、`automatic` 字段决定是否轮询，避免前端另维护一份域名表。

## 核对结果

“未确认”表示没有找到可用于当前模型凭据的公开查询契约，不代表服务端不存在接口。控制台内部接口不自动当作稳定 API。

| Provider / preset                                      | 官方查询与凭据                                                                                  | 当前接入                                                 |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| DeepSeek (`deepseek`)                                  | 模型 Key 调用 `/user/balance`，返回余额；不是累计扣费                                           | 自动查询余额，保留返回币种                               |
| Kimi / Moonshot (`moonshot`)                           | 模型 Key 调用 `/v1/users/me/balance`；中国与国际站分别为 CNY、USD，账号不互通                   | 自动查询余额                                             |
| MiniMax (`minimax`)                                    | 官方 CLI 对 `sk-api-` Key 调用 `/account/query_balance`；订阅 Key 调用 `/v1/token_plan/remains` | 自动查询余额或套餐百分比；未声明币种的余额保持“上游单位” |
| Z.AI (`zai`)                                           | 官方插件使用 `/api/monitor/usage/quota/limit` 查询 Coding Plan 百分比；不是货币账单             | Coding Plan 端点自动查询额度；标准端点不冒用套餐统计     |
| 阿里百炼按量 (`alibabaStandard`)                       | 费用与成本 OpenAPI 提供余额/账单，需 AccessKey 签名及权限；模型 API Key 不替代 AccessKey        | 不使用模型 Key 探测账单接口                              |
| 阿里 Coding Plan (`coding-plan`)                       | 文档提供控制台套餐统计；未确认可用当前模型 Key 调用的公开查询接口                               | 不自动显示金额                                           |
| 阿里 Token Plan (`token-plan`)                         | 同上，套餐控制台与模型调用凭据分别处理                                                          | 不自动显示金额                                           |
| 千问AI / QwenCloud 按量 (`qwencloud-standard`)         | 文档提供 Billing / Pay-as-you-go 控制台账单；未确认公开的模型 Key 账单 API                      | 不自动显示金额                                           |
| 千问AI / QwenCloud Token Plan (`qwencloud-token-plan`) | 文档提供套餐管理与 Credits；未确认模型 Key 的公开查询 API                                       | 不自动显示金额                                           |
| ModelScope (`modelscope`)                              | 官方提供 API Inference 用量/额度说明与控制台；未确认稳定公开的模型 Token 查询契约               | 标记未验证，不显示金额                                   |
| Idealab (`idealab`)                                    | 内部服务，公开文档不足，无法确认官方账单查询契约                                                | 标记未验证，不显示金额                                   |
| Mistral 官方端点                                       | Admin API `/v1/admin/usage` 有费用数据，但需 Enterprise Admin API Key                           | 当前普通模型 Key 不自动查询、不显示估算扣费              |
| Anthropic 官方端点                                     | Usage / Cost Analytics API，需要组织 Admin 凭据                                                 | 当前普通模型 Key 不自动查询                              |
| OpenAI 官方端点                                        | Organization Usage / Costs API，需要 Admin Key                                                  | 当前普通模型 Key 不自动查询                              |
| Gemini 官方端点                                        | AI Studio / Cloud Billing 提供账单；模型 API Key 不等于 Cloud Billing 查询凭据                  | 不自动显示估算扣费                                       |

MiniMax 只使用官方返回的剩余百分比计算已用百分比，不把容易混淆的 `usage_count`
当作消费。无限或不适用的窗口、缺失/非法数值不伪造为 0。Z.AI 按其官方插件的鉴权约定查询，仅使用百分比，不推算货币金额。

## 官方依据

- [DeepSeek 余额接口](https://api-docs.deepseek.com/api/get-user-balance)
- [Kimi 余额接口](https://platform.kimi.ai/docs/api/balance)
- [MiniMax M Plan 查询说明](https://platform.minimax.io/docs/m-plan/faq)
- [MiniMax 官方 CLI 的查询端点选择](https://github.com/MiniMax-AI/cli/blob/main/src/client/endpoints.ts)
- [MiniMax 官方 CLI 的额度与余额响应类型](https://github.com/MiniMax-AI/cli/blob/main/src/types/api.ts)
- [Z.AI 官方用量查询插件](https://github.com/zai-org/zai-coding-plugins/blob/main/plugins/glm-plan-usage/skills/usage-query-skill/scripts/query-usage.mjs)
- [阿里云费用与成本 OpenAPI](https://help.aliyun.com/en/user-center/developer-reference/api-bssopenapi-2017-12-14-overview)
- [千问AI账单控制台说明](https://platform.qianwenai.com/docs/resources/bill-query)
- [QwenCloud 账单控制台说明](https://docs.qwencloud.com/resources/bill-query)
- [ModelScope API Inference](https://modelscope.cn/docs/model-service/API-Inference/intro)
- [Mistral Admin API](https://docs.mistral.ai/admin/admin-api/usage-metrics)
- [Anthropic Usage / Cost API](https://platform.claude.com/docs/en/manage-claude/usage-cost-api)
- [OpenAI Organization Usage API](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage)
- [Gemini 计费说明](https://ai.google.dev/gemini-api/docs/billing)
