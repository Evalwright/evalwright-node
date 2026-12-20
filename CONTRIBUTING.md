# Contributing

Thanks for helping improve the Evalwright Node SDK.

## How this repository works

The SDK is developed in Evalwright's main repository, next to the API it talks
to, and copied here automatically. The API prepares the prompt text and variable
slots. The SDK fills those slots locally so caller values stay on the caller's server.

You can open issues and pull requests here as usual. A maintainer applies an
accepted pull request in the main repository, credits you as its author, and
the next sync brings it back here. The pull request is then closed with a link
to that change.

## Install from source

Use Node.js 22 or 24 and npm 11. In the parent directory of your backend, run

```sh
git clone https://github.com/Evalwright/evalwright-node.git
cd evalwright-node
npm ci
npm run build
npm pack --ignore-scripts
```

In your backend directory, install the archive using the filename printed by
`npm pack`. For version 0.1.0, run

```sh
npm install ../evalwright-node/evalwright-sdk-0.1.0.tgz
```

## Before you open a pull request

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
npm run check:package
```

## Reporting a security problem

Do not open a public issue. Email privacy@evalwright.com instead.
