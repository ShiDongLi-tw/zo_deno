# Deno Deploy deployment

## Files

- `main.js`
- `deno.json`

## Local test

```bash
cp .env.example .env
# edit .env
deno task dev
```

## Deploy

Create a Deno Deploy project, select this folder/repository, set entrypoint to `main.js`, then add environment variables:

- `ZO_ACCESS_TOKEN`
- `PROXY_API_KEY`
- `DEFAULT_MODEL` optional

Cherry Studio Base URL: your Deno Deploy URL.
