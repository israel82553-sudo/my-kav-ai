# AGENTS.md — my-kav-ai

## Project
Hebrew telephone AI assistant for Yemot HaMashiach, deployed on Render (https://my-kav-ai-jm11.onrender.com).
Node.js 20+ (Render configured for 22), Express, ffmpeg-static. Most logic lives in server.js; consult README.md, package.json and render.yaml before editing.
Yemot documentation: https://f2.freeivr.co.il/ — verify API syntax and compatibility against the documentation, not guesses.

## Non-negotiable requirements
- Use free API tiers only; do not add paid services or enable billing. Respect quotas and rate limits.
- Accuracy over fluency: never invent facts, sources or current information. If unavailable, say so briefly in Hebrew.
- Default spoken answers: 2–4 sentences, usually 30–80 words; expand when explicitly requested. Preserve voice, pace and length controls.
- For current information, search the web; preserve the requested site and time window. Use Asia/Jerusalem for today's date. For today-only news, verify original publication date and source domain; do not substitute old or merely updated articles. If verification is impossible, abstain.
- Prefer lightweight deterministic source/date validation over a second AI call for every answer. Do not claim model instructions alone independently verify facts.
- Keep phone latency low; avoid unnecessary API calls, retries, dependencies and broad rewrites. Preserve existing deadlines and privacy-safe logging.
- Never commit API keys, Yemot tokens, phone numbers, recordings or private history. Use environment variables; do not expose secrets in logs or test output.

## Preserve existing behavior
- General AI extension 5, history extension 9, internal audio storage extension 1, dedicated podcast extension 2 (defaults; honor configuration).
- Recording and Hebrew keypad input, interruption, history playback/continue/delete/rename, voice/pace/length controls, hold music, podcast search and native playback controls, resume and segmentation.
- Keep Yemot response syntax, file paths, extension configuration, callback handling and Render health endpoint compatible.
- Preserve SSRF protections and safe media download limits.

## Workflow
- Start by syncing with GitHub main and checking git status. Read relevant code; make minimal focused changes.
- Use a separate branch for runtime changes. Do not merge to main or deploy without explicit owner approval. Avoid concurrent edits from ChatGPT and Codex.
- Run node --check server.js and available tests. Add focused regression tests for changed behavior, using mocks for external APIs where practical. Never claim tests passed unless actually run.
- Check ordinary short answers, explicit long/short mode, current news from a named site, stale/missing dates, search failure and quota exhaustion. Check telephone input, interruption, history and podcast playback when relevant.
- Live API and phone tests require appropriate credentials and owner participation. Do not expose credentials or invoke side-effecting production endpoints without authorization.
- Report changes, tests actually run, remaining risks and rollback path in concise Hebrew. Keep README/configuration aligned with code.

## Handoff (2026-12-07)
PR #2 was merged into main (commit 5aaedc02b935c9780bf6e106f2fa18cef43fcbff): concise answer prompts, explicit long mode, dynamic Israel date, Groq browser search tool_choice required, and instructions to check source/date and abstain on failure.
Limitations: no independent source/date validation yet; Gemini's decision to invoke search is still prompt-driven; Groq compatibility with required tool choice, syntax/runtime tests, Render deployment and actual telephone behavior have not been verified in this handoff. Prioritize checking these before further feature work. Do not assume the fix works just because it was merged.
