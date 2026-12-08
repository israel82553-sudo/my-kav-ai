# AGENTS.md — my-kav-ai

## Project rules
- Hebrew telephone AI assistant for Yemot HaMashiach, running on Node.js/Express and Render. See README.md, package.json and render.yaml for architecture.
- Use free API tiers only; respect quotas. Never enable paid services or billing.
- Prioritize accuracy, completeness and relevance over brevity. Keep spoken answers clear and efficient, but adapt length to the request rather than enforcing a fixed word limit.
- Answer the caller's actual question. For requested news, read verified news summaries aloud; never redirect the caller to a website instead.
- For current information, require search. Respect the caller's requested source and time window. Interpret "today" in Asia/Jerusalem; verify original publication date and source domain. Report missing or unverified results briefly instead of inventing news.
- Prefer lightweight source/date validation; avoid duplicate searches, unnecessary AI calls, retries and long phone delays.
- Preserve all existing Yemot features and response compatibility, including recording/keypad input, interruption, history, voice controls and podcasts. Verify API details at https://f2.freeivr.co.il/.
- Protect secrets and caller data; preserve SSRF and media-download safeguards.

## Development workflow
- Read relevant files and make focused changes. Keep README/configuration aligned with behavior.
- Run syntax checks and focused regression tests. Report only tests actually run, remaining risks and rollback guidance in Hebrew.
- Use separate branches for runtime changes. Do not merge or deploy without owner approval. Avoid conflicting edits with Codex.
