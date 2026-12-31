# Google Maps Scraper MCP Server and CLI

- Start with [Development](README.md#development) and the [package scripts](package.json). Use Node.js 18.3 or newer. The tests need no dependency installation or live API key.
- Run `npm test` at the repository root. For a CLI smoke check, `node src/cli.js tools` fetches the remote tool list and needs a network connection. The [test helpers](test/helpers.js) provide a loopback server for protocol tests.
- For changes to tool arguments or output, check the [CLI](src/cli.js), [stdio transport](src/stdio.js), [remote client](src/remote.js) and the relevant [tests](test/). Keep the [public examples](README.md) consistent with supported behavior. Keep real credentials out of examples and fixtures.
