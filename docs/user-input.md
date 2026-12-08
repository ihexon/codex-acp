# User-input forms

Clients advertise `capabilities.elicitation.form` to receive native
`item/tool/requestUserInput` requests as session-scoped `elicitation/create`
forms. The form uses the original question IDs as keys. Choices, optional notes,
and free-text fields describe how the client may answer each question.
Free-text properties marked with `format: "password"` call for masked entry.

`_meta.codex.isBlocking` indicates whether the request participates in ACP v2
foreground state tracking. A blocking form can leave the session in
`requires_action` when no other foreground work is running. A non-blocking
form leaves that state alone. A legacy App Server that omits the flag is
treated as blocking. A number in `_meta.codex.autoResolutionMs` gives the
resolution deadline in milliseconds, and `null` means no deadline.

Return `accept` with fields keyed by the original form IDs to answer the
request. Declining, cancelling, an expired deadline, or a client without
form support returns no answers to App Server.
