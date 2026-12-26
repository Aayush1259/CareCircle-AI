# CareCircle: technical design

Updated December 26, 2026. The product goals are in [PRD.md](./PRD.md).

## Parts

```text
Browser (React)  ->  API (Express, TypeScript)  ->  Supabase: sign-in, database, files
                                                ->  OpenAI: summaries and answers
                                                ->  Email
```

Without keys for the last three, the API runs in demo mode with made-up patients kept in memory.

## How one request is handled

1. The sign-in token says who is asking. It holds no health details and no permissions.
2. The server looks up whether that person may open the named patient. If not, it refuses.
3. The request gets that one patient's record through `AsyncLocalStorage`, which keeps a separate value for each request even when many overlap.
4. The route checks the role before it reads or changes anything.

## Decisions and why

| Decision | Why | What it costs |
|---|---|---|
| One record per request, not a filter in every query | A forgotten filter leaks data. A record that was never loaded cannot | Each patient is loaded separately |
| Access is checked on every request | Removing someone works at once | One more look-up per request |
| Emergency words are checked by rules, before the AI | The reply is the same every time and works when the AI is down | The rules can miss unusual wording |
| PDFs are read in a separate thread, one at a time, with limits of 20 seconds and 256 MB | One heavy file used to hold up everyone | Many files at once wait in a line |
| File type comes from the first bytes | The name and type are only what the sender claims | Only PDF, PNG and JPEG documents |
| Passwords are scrambled with scrypt when Supabase does not handle them | A copy of the memory does not reveal them | 50 sign-ins at once take about 0.6 seconds each |
| Limits are kept in memory, not in Redis | The API runs as one server | They reset on a restart. A second server would need Redis |
| No webhooks | No outside service has to tell the app anything | |

## Attacks that were tried

`apps/api/stress/stress.mjs` starts its own server with every outside service switched off. It cannot reach the live site or the database.

| Attack | Result now | Before |
|---|---|---|
| Broken picture | Marked as failed | **The whole server shut down** |
| 243 KB picture that opens into 16,000 by 16,000 dots | Others wait under 0.1 seconds | Not tried |
| Small PDF that opens into 8 MB of text, five at once | Others wait under 0.1 seconds | Others waited 3 seconds |
| Asking for a password reset to learn who has an account | Same answer for everyone | Different answers |
| Signing in with the demo password after someone changes email | Refused | Worked in demo mode |
| 9 MB request before signing in | Refused | Accepted |
| Web page renamed to `scan.pdf` | Refused | Accepted |
| `=HYPERLINK(...)` in a note, then exported | Stays text | Ran as a formula in Excel |
| HTML typed into a note, then emailed | Stays text | Became part of the email |
| Database code in sign-in, ids and links | Refused, 42 tries | Refused |
| Guessing a password | Stops after 20 tries in 15 minutes | Same |
| Changed, unsigned or out-of-date tokens | Refused, 5 kinds | Same |
| Another family's patient | Refused | Same |

The database calls use the Supabase client with separate values, never text joined into a query. That was checked by reading the code. The attack test itself runs without a database.

## How an account is deleted

| Choice | Why |
|---|---|
| The order is files, patient records, access and chats, sign-in, then the profile | If one step fails, the person can still sign in and try again |
| The user row is emptied, not removed | The database deletes everything linked to a removed user, including notes in other families' records |
| It is refused while others still use the person's patient record | They would lose it without warning |
| Demo accounts are refused by the server, not only hidden on the page | Anyone can sign in to them |

## What these tests do not show

- They ran on one laptop in demo mode. They say nothing about the speed of the live site or of Supabase.
- They were written by the person who wrote the app. Nobody independent has looked for weaknesses.
- A sign-in token stays valid for up to 7 days after signing out or changing a password. It stops at once when the account is deleted.
- Account deletion was checked against a stand-in for Supabase, not the real one.
- The sign-in limit trusts the address given by the hosting company's proxy, so it depends on that set-up.

## Run the checks

```bash
npm run test
npm run typecheck --workspace @carecircle/api
npm run stress --workspace @carecircle/api
```
