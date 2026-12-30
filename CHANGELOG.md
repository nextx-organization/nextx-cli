# Changelog

## 0.7.1

- `export` no longer leaves an empty file behind when the first request is refused, so the corrected command can run right away.

## 0.7.0

- `api ls`, `api describe`, `api sample`, `api check`: look up any open endpoint, its required fields and scope, print a sample body, and check a body on your machine before sending.
- `api diff <old> [new]`: compares two OpenAPI files and lists what would break your code. Exits with code 1 when something breaks, so it can run in your CI.
- Short commands for every module: `crm contacts list --page-size 20`, `crm contacts get <id>`, `sales open orders create --input order.json`. The body is checked first; writes ask for confirmation in a terminal.
- `export <list> -o file.csv` saves a whole list and continues where it stopped; `import <list> file.csv --dry-run` checks every row, then sends each one once and writes the failed rows to `<file>.errors.csv`.
- `keys check` lists keys about to expire, keys without scopes, refused calls and unused scopes. `keys rotate <id> --grace 7d` creates a key with the same access and lets the old one end later.
- `logs tail <key>` follows the calls of one key. `webhooks replay --from <time>` sends the failed deliveries of a period again. `docs search <words>` searches endpoints and guides.
- A mistyped short command such as `gym memberz list` now stops with an error and the list of commands. It is no longer sent to the assistant as a question.
- `keys create` and `keys rotate` ask about each sensitive permission (delete, approve, payroll, refund…) on its own. In scripts, name them with `--confirm-sensitive`. Such keys last at most 180 days.

## 0.5.0

- New `app dev`: run your app on your own machine while testing it in your test company. Opens a Cloudflare quick tunnel to `--port` (needs `cloudflared`), or uses `--url <https_url>` you already have, then starts a dev session: cards, buttons and automation actions of the app in your test company call that URL (paths from `nextx.app.json` are kept) instead of the deployed one. The session renews itself every 5 minutes, expires after 15 minutes without renewal, and closes on Ctrl+C. Only works in a developer test company — real companies are never affected.

## 0.4.1

- Same features as 0.4.0; fixes a test that assumed one brand's environment variable name.

## 0.4.0

- New `app` commands to build apps that plug into the product: `app init` writes a starter `nextx.app.json` and a small server that verifies the context ticket; `app link`, `app validate`, `app deploy` (immutable versions, `--dry-run`), `app versions` and `app show`. Manifest errors are listed with their JSON path. A webhook signing secret is shown once on the first deploy that declares webhooks.
- New `app logs`: every call the product made to your app (cards, buttons) across installs — outcome, time, surface, error detail. `--errors` shows failed calls only, `--outcome` filters one outcome, `-f` keeps following.
- New `app check`: the automated checklist that must pass before an app is published to the marketplace — manifest deployed, support email, HTTPS privacy policy, public HTTPS iframe origins, data erasure handled, card P95 under 1.5 s and card error rate under 2% over 7 days. Exits with code 1 while something is red, so it can run in your CI.
- New `app preview <extension_id> [--record <id>]`: calls one card of the latest version from your own workspace, without cache, and prints the blocks, time and size.

## 0.3.12

- New `login --read-only`: the server issues a read-only session and refuses every add, edit or delete. Recommended when an AI assistant logs in. The MCP connection of that profile asks for read scopes only, and `status` shows the access.
- `login --read-only` on a machine without a browser uses the device code instead of the QR code.

## 0.3.11

- Release builds for macOS moved to a newer build image.

## 0.3.10

- AI usage now shows questions per week instead of turns per month.

## 0.3.9

- The assistant now answers with the commands of the CLI you are using.

## 0.3.8

- A workspace without an AI plan can still ask how-to questions in chat and with `-p`, up to the free daily limit.

## 0.3.7

- `-p` on a terminal now renders the answer: headings, bold, lists and tables. Piped or redirected output stays the raw text.
- `webhooks events` and `status` show only the modules and roles of your product.

## 0.3.5

- Vietnamese help keeps technical terms in English (API key, session, scope, signature, secret, retry, exit code, permission mode, output format, sandbox), and argument placeholders are English everywhere (`/rename <name>`, `/attach <file>`, `/config [key value]`).

## 0.3.4

- Every file in a GitHub release now has a signed build provenance attestation: `gh attestation verify <file> --repo <owner/repo>`. Release notes list the install commands and how to verify a download.
- Security reports go through GitHub's private vulnerability reporting on this repository.

## 0.3.3

- Maintenance release: tidier source comments, no change in behaviour.

## 0.3.2

- `tools list`, the MCP sign-in and help examples follow the modules your product offers.

## 0.3.1

- Help examples (`keys create --scopes`, `ci policy`) show permission codes of your own product.
- Release: a version already on npm is skipped instead of failing the release.

## 0.3.0

- `ci policy request|list|show|revoke|kinds`: pre-approval policies let a CI repository write on its own — chosen write permissions, a total row ceiling (up to 1000), at most 30 days. Anyone requests; an API-key manager approves (or `--approve` if you are one). A CI session cannot request, approve or revoke a policy.
- In CI (`login --ci`, no terminal) with `--mode auto`, proposals are sent for confirmation and the server applies them only within an active policy; otherwise they stay a proposal (exit code 7). `-p --json` reports `proposals[0].applied` and exits 0 when written.
- A CI session calls the API directly with the permissions of the person who added the repository; it cannot create API keys, CI trusts, policies, sessions or other long-lived access.
- `ci trust add` no longer takes write options — use `ci policy request`. Policy ids are shown by their last 8 characters.

## 0.2.0

- `--model`: answer with your own model on your machine — Claude, Gemini, GPT, Grok or Ollama — using your workspace tools over MCP. Writes still only create a proposal you confirm. `model add|list|remove|default`, and `/model` switches inside the chat.
- AI tool access (`tools`, `--model`) now works in workspaces that allow verified AI apps only (the default): the CLI identifies itself with a client metadata document on the developer portal instead of registering a new client.
- `login --ci`: GitHub Actions / GitLab CI sign in with their OIDC token, no secret. Admins allow a repository with `ci trust add`.

## 0.1.1

- x64 builds (Intel Mac, Linux, Windows) now target every x64 CPU, including older Intel Macs without AVX2.
- Browser login exits as soon as the browser returns; `login --device` works with the new device-code sign-in page.

## 0.1.0

First release.

- Chat with the assistant in the terminal, with slash commands, file attachments, permission modes and confirmed writes.
- Login: browser (PKCE), QR via the mobile app, device code, API key, CI OIDC.
- `-p` / `--json` / `--output-format stream-json` for scripts and agents.
- `tools`, `api`, `keys`, `webhooks` (including `listen --forward-to` and `verify`), `mcp install|serve`, `doctor`, `completion`, `update`, `init`.
