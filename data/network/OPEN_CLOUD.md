# Open Cloud and RBI badge evidence

The static Networker viewer reads saved public observations. Collection runs in a private process or GitHub Actions; a page load does not call Roblox or request a credential.

## Sources and migration choices

- Badge membership comparison is adapted from the owner's requested [RBI v0.13 source, commit `dbf5834531a184ffeb1fd3a3a0be5469125bae3b`](https://github.com/nitwi/rbi/blob/dbf5834531a184ffeb1fd3a3a0be5469125bae3b/rai_slash.py). The reusable operation is the intersection of unique user badge IDs and a game's badge catalog. No likelihood score, minimum playtime, ownership conclusion or fixed badge target is inferred.
- Existing 22 equipped-avatar presets remain pinned to RBI v0.18.1.1-beta as documented in `rbi-presets.json`; existing explained username comparisons also remain in place.
- [Open Cloud inventory reference](https://create.roblox.com/docs/cloud/reference/features/inventories) and [guide](https://create.roblox.com/docs/cloud/guides/inventory): `GET https://apis.roblox.com/cloud/v2/users/{user_id}/inventory-items`, `filter=badges=true`, `maxPageSize=100`, `pageToken`/`nextPageToken`. Badge IDs are **`inventoryItems[].badgeDetails.badgeId`**, never an asset ID or inventory-item path. `addTime`, when supplied and valid, is the badge award timestamp.
- The [public inventory visibility endpoint](https://create.roblox.com/docs/cloud/reference/domains/inventory) is checked without credentials: `GET https://inventory.roblox.com/v1/users/{userId}/can-view-inventory`. Only literal `canView: true` permits the credential-bearing request. A failed check is not proof that the user made their inventory private.
- The [public game badge catalog](https://create.roblox.com/docs/cloud/reference/domains/badges) is read from `GET https://badges.roblox.com/v1/universes/5750914919/badges`. Fisch universe ID `5750914919` comes from the pinned RBI source. The catalog is collected separately and has its own coverage and observation time.
- [Roblox's avatar retirement notice](https://devforum.roblox.com/t/official-list-of-deprecated-web-endpoints/62889/126) schedules removal of the old avatar routes beginning December 11, 2026. New avatar collection uses [`GET https://avatar.roblox.com/v4/avatar/users/{userId}?selectionTypes=AvatarModel`](https://create.roblox.com/docs/cloud/reference/domains/avatar). Its nested `avatarModel` is normalized into the existing equipped-asset schema. RGB v4 body colors are never treated as directly comparable to historical BrickColor IDs.

## Configure collection

1. Create a dedicated Open Cloud API key in [Roblox Creator Dashboard](https://create.roblox.com/dashboard/credentials), following [Roblox's key documentation](https://create.roblox.com/docs/cloud/auth/api-keys). Public inventories are readable by a valid key without the target owner's private-inventory scope. This collector does not read private inventories, even if its key could authorize them.
2. Add it to this repository's **Settings → Secrets and variables → Actions** as `ROBLOX_OPEN_CLOUD_API_KEY`. Keep the value in the secret store; do not put it in source, a JSON artifact, an issue, a PR, the webpage or chat.
3. Run **Collect public badge evidence**. Start with a single exact saved Roblox ID to verify the key, then collect the saved account cohort. The default page cap is 10 per account and the workflow's total request cap is 200. Rate and retry budgets also apply.
4. Download the resulting `public-badge-evidence-<run>-<attempt>` artifact and review its `network-badges.json`. Check statuses, account IDs, source times and catalog completeness before accepting it as public evidence.

The workflow has read-only repository permissions and never commits or deploys. It does not expose the secret to its validation step. With no configured key, the collector makes **zero network requests** and returns explicit `not_configured` records. A missing key is not an empty inventory.

For a local run where the private runtime already supplies the environment variable:

```sh
python tools/scan_network_badges.py \
  --user-id 1316700350 \
  --max-pages 10 \
  --max-requests 200 \
  --output /tmp/badge-review.json
```

Omit `--user-id` for the bounded default cohort from the ledger and saved account snapshot. Additional exact saved IDs may be selected explicitly. The output must be a **new path**; existing files are refused. Keep each reviewed collection separately and retain previous accepted observations in version history. After publication is authorized, a reviewed artifact can be committed as `site/network-badges.json`. The UI's missing-overlay state works before the first collection, so a key is not required to use existing Networker features.

## Credential and collection boundaries

### Existing avatar and relationship evidence

`tools/refresh_network_avatars.py` starts from the saved network snapshot and merges current ledger identities by exact ID. It retains saved reference accounts, external neighbor records, website observations and original social API probes. It makes no friend/follow API requests. Each avatar and thumbnail attempt is retained in its corresponding history with the original source and timestamp; the latest attempt is also separate. A failed refresh keeps the prior readable observation without updating its time. The comparison-snapshot workflow reapplies the website journals only after this preservation step.

The key is sent only as an `x-api-key` header to the fixed HTTPS Open Cloud inventory route. It is never sent to the avatar API, inventory-visibility probe or badge catalog. Redirects are refused. There are no cookies, arbitrary URLs, credential URL parameters, legacy user-badge fallback, OAuth authorization requests or private-inventory fallback.

Requests use bounded timeouts, pacing, retry counts, per-account pages and a total budget. Rate-limit delays are honored within the wait budget. The response body and raw exception text are not copied into logs or public error fields; exported errors use controlled descriptions. Public observations store source URLs, response status and actual check times.

## Coverage and interpretation

| State | Meaning | What may be displayed |
| --- | --- | --- |
| `complete` | Valid pages exhausted pagination | Exact unique observed badge count; zero is valid only here |
| `partial` | Valid positive rows exist or a valid page was read, but pagination failed or hit a cap | Observed positives with incomplete coverage; no exhaustive absence claim |
| `unavailable` | No usable inventory result | Reason/check time; no badge total or zero assertion |
| `not_configured` | No server-side key; no inventory request made | Collection is not configured; no counts |

Duplicate IDs do not increase counts. A repeated token, malformed response, access denial or exhausted request/page budget cannot become a complete inventory. A generic 403 is access unavailable, not a diagnosis of the target's privacy settings.

Fisch matches are exact ID intersections with the separately collected Fisch badge catalog. A Fisch share percentage is displayed only when **both the account inventory and game catalog are complete**. A partial catalog can establish known positive matches but cannot prove that other observed badges are unrelated to Fisch. A zero-badge denominator has no percentage.

The badge panel follows the inspected graph node. When it differs from the root, shared exact badge IDs are shown as observations with each account's independent coverage; no link is added to the relationship map. These records do not alter ranks, historical balances, Standout flags, existing username comparisons or avatar preset eligibility.

`observed_at` and `checked_at` describe collection. `awarded_at` is present only when the API supplies a valid `addTime`; the UI labels it as an API-provided award time. Missing award dates remain unknown. Neither a scan date nor a leaderboard screenshot timestamp is substituted for an award date.

## Validation

```sh
python -m unittest discover -s tests -p 'test_network*.py'
node --test tests/test_network_badges.cjs tests/test_network_avatar_v4.cjs tests/test_networker_focus.cjs
```

The dedicated Networker pull-request checks run without credentials. The Pages workflow also checks the new contracts before publishing reviewed changes.
