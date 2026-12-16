# Branch flow

```
bugfix/* or feature/*  ->  DEV  ->  UAT  ->  1.0.0 (version branch)  ->  main (tag v1.0.0)
```

- Start every bug fix, change or new task from `DEV`, and open the pull request back into `DEV`.
- Move work forward only by pull request: `DEV` to `UAT`, `UAT` to the version branch, version branch to `main`.
- Do not push directly to `DEV`, `UAT` or `main`.
- Version branches are named with the number only: `1.0.0`, `1.0.1`, `1.0.2`.
- Urgent production bug: branch `hotfix/*` from `main`, open a pull request into `main`, then merge `main` back into `DEV`.

# Environments

Each server has its own `.env` (never committed; `.env.example` lists the keys).

| Server | Deploys from | API address | Database |
|---|---|---|---|
| UAT | `UAT` / version branch | `https://uat-api.drecthr.com` | UAT database only |
| Production | `main` | `https://hrms.backendapihub.com` | production database |

`DATABASE_URL`, `BACKEND_PUBLIC_URL`, `FRONTEND_URL`, `CORS_ORIGIN` and all secrets differ between the two.
