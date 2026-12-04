# Session outputs

Set `CODEX_ACP_SESSION_OUTPUTS_DIR` to an absolute POSIX directory owned by the
adapter's Bot runtime. The session owns the subdirectory named for its Codex
thread ID. Developer instructions direct the model to write finished files there.

During ACP v2 chat and session replay, the adapter publishes current files as
standard `resource_link` content in session updates. The URI identifies the
file inside the runtime, and the link carries its display name, size and last
modification time. The files remain in the workspace volume. The managing
hardware service authorizes download requests and reclaims files seven days
after their last write. The adapter omits expired files from output links.

Standard `session/delete` removes the session. Its output files stay in the
output store until the managing hardware service reclaims them.
