# Notes Sync API

[![CI](https://github.com/GurbaniWorldWide/NotesSync-API/actions/workflows/ci.yml/badge.svg)](https://github.com/GurbaniWorldWide/NotesSync-API/actions/workflows/ci.yml)

A backend for mobile note apps that must work offline and sync later. Built with TypeScript, Express 5, Zod and SQLite.

## How sync works

Every saved change gets the next revision number for that user.

1. **Pull:** the device sends the last revision it has seen (`cursor`) and receives everything newer, including deletions.
2. **Push:** the device sends its edits, each with the revision it was based on.
3. **Conflict:** if the note has changed since then, the server keeps its copy and returns it, so the app can let the user decide.

Resending a change after a lost response is safe.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/auth/register` | Create an account, returns a token |
| POST | `/auth/login` | Returns a token |
| POST | `/auth/logout` | Ends the session |
| GET | `/sync?cursor=0&limit=100` | Pull changes |
| POST | `/sync` | Push changes |
| GET | `/health` | Health check |

Example push, sent with `Authorization: Bearer <token>`:

```json
{
  "changes": [
    {
      "id": "7f1c1c52-3d0c-4d0e-9a53-0d2f3f0c8a11",
      "title": "Shopping",
      "body": "Milk, eggs",
      "deleted": false,
      "baseRevision": 0
    }
  ]
}
```

## Security

- Passwords are hashed with scrypt and a random salt
- Session tokens are random, expire after 30 days, and are stored only as hashes
- Login and registration are rate limited
- All input is validated, and all SQL is parameterised

Rate limits are held in memory, so they apply to a single server process. Run it behind HTTPS.

## Run it

Requires Node 22.13 or newer. SQLite is built into Node, so there is nothing else to install.

```bash
npm install
npm run dev      # http://localhost:3000
npm test
```

Settings: `PORT` (default 3000) and `DATABASE_PATH` (default `notes.db`).
