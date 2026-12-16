# Contributing

Thanks for helping improve the Evalwright Node SDK.

## How this repository works

The SDK is developed in Evalwright's main repository, next to the API it talks
to, and copied here automatically. The files in `src/template/` hold the
template rules the Evalwright benchmark also uses, so the SDK renders exactly
the text a benchmark measured.

You can open issues and pull requests here as usual. A maintainer applies an
accepted pull request in the main repository, credits you as its author, and
the next sync brings it back here. The pull request is then closed with a link
to that change.

## Before you open a pull request

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
npm run check:package
```

Changes to `src/template/` change how every Evalwright prompt renders, in the
SDK and in benchmarks alike. Open an issue first to discuss them.

## Reporting a security problem

Do not open a public issue. Email privacy@evalwright.com instead.
