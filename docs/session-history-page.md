# ACP 会话历史分页

ACP v2 初始化响应通过 `_meta["com.oomol.leina/sessionHistory"] = {"version":1}` 声明能力。

客户端用原会话 ID 和工作目录发送 `session/resume`，设置 `replayFrom: {"type":"start"}` 和 `_meta["com.oomol.leina/sessionHistory"] = true`。使用分页存储的会话最多回放最近 100 个已落盘条目，随后按原有顺序发送回放完成和实时状态。响应的能力键携带 `{"before": <cursor 或 null>}`。旧存储仍完整回放，响应省略该键。

客户端在已恢复的会话上调用 `_com.oomol.leina/history/page`，传入 `{"sessionId":"<session-id>","cursor":"<before>"}`。响应包含从旧到新排列的 ACP v2 `updates` 和下一页的 `before`。游标为 `null` 时已读到最早记录。重复请求同一游标可读取同一页，读取不会发送实时通知。

参数无效时返回 ACP 参数错误。会话未恢复、已关闭或底层存储不可用时返回错误，客户端可以重试当前页。游标随原会话使用，由底层会话存储校验。
