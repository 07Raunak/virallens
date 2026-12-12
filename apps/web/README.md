# ViralLens Web

The Next.js App Router frontend for the ViralLens document library and cited chat.

## Development

Run PostgreSQL and the API first, then start the web workspace from the repository root:

```bash
npm run dev --workspace apps/web
```

The browser calls the Express API at `NEXT_PUBLIC_API_URL` or `http://localhost:4000`, sends session cookies with credentials, and renders answers as plain text with server-verified citations.
