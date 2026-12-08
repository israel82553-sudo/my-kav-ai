# AGENTS.md — my-kav-ai

## Project
Hebrew telephone AI assistant for Yemot HaMashiach, deployed on Render (https://my-kav-ai-jm11.onrender.com).
Node.js 20+ (Render configured for 22), Express, ffmpeg-static. Most logic lives in server.js; consult README.md, package.json and render.yaml before editing.
Yemot documentation: https://f2.freeivr.co.il/ — verify API syntax and compatibility against the documentation, not guesses.

## Non-negotiable requirements
- Use free API tiers only; do not add paid services or enable billing. Respect quotas and rate limits.
- Prioritize reliability, completeness, relevance, latency, and concision in that order. Give a direct answer in Hebrew. Keep simple answers short and cover the essential details of complex ones. Use length guidance flexibly and preserve voice, pace and length controls.
- The server must route recognized current questions and explicit search requests to web search, including from voice transcripts. Model tool calls may cover additional phrasings. If lookup fails, say so explicitly without answering from memory.
- Preserve the requested publisher and time window. Check candidate URLs and the final publisher hostname. Verify original article publication metadata in Asia/Jerusalem and ignore last-modified dates. Reject out-of-window or undated articles for date-scoped news.
- Use Groq's returned source URLs as candidates and publisher metadata as evidence for news. Read several verified headlines with their publisher summaries. Read any relevant partial results and say briefly what is missing. Speak the information without directing the caller to a site or reading URLs.
- Prefer deterministic source/date checks without another AI call. Bound discovery, page verification and retries within the existing turn deadline. Do not repeat a lookup per model tool call or rotate keys to bypass an organization's rate limits. Preserve privacy-safe logging.
- Never commit API keys, Yemot tokens, phone numbers, recordings or private history. Use environment variables; do not expose secrets in logs or test output.

## Preserve existing behavior
- General AI extension 5, history extension 9, internal audio storage extension 1, dedicated podcast extension 2 (defaults; honor configuration).
- Recording and Hebrew keypad input, interruption, history playback/continue/delete/rename, voice/pace/length controls, hold music, podcast search and native playback controls, resume and segmentation.
- Keep Yemot response syntax, file paths, extension configuration, callback handling and Render health endpoint compatible.
- Preserve SSRF protections and safe media download limits.

## Workflow
- Start by syncing with GitHub main and checking git status. Read relevant code; make minimal focused changes.
- Use a separate branch for runtime changes. Do not merge to main or deploy without explicit owner approval. Avoid concurrent edits from ChatGPT and Codex.
- Run node --check server.js, node --check web-search.js and npm test. Add focused regression tests for changed behavior with mocked APIs. Never claim tests passed unless actually run.
- Check ordinary short answers, explicit long/short mode, current news from a named site, stale/missing dates, search failure and quota exhaustion. Check telephone input, interruption, history and podcast playback when relevant.
- Live API and phone tests require appropriate credentials and owner participation. Do not expose credentials or invoke side-effecting production endpoints without authorization.
- Report changes, tests actually run, remaining risks and rollback path in concise Hebrew. Keep README/configuration aligned with code.

## Live verification after a search change
Use a test call in extension 5 to check today's Israeli football news from Sport 5 with the owner. Verify the originals, the short and detailed modes, how the system handles partial or missing results, response time and account quotas. A passing health check verifies server availability only.
