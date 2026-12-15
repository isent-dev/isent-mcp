# Changelog

## [1.3.0](https://github.com/isent-dev/isent-mcp/compare/v1.2.0...v1.3.0) (2026-12-15)


### Features

* Supply an inline image with a content ID on a single send, then reference it with `cid:` in the HTML. Attachments without a content ID stay regular downloads. ([#11](https://github.com/isent-dev/isent-mcp/issues/11)) ([011d34a](https://github.com/isent-dev/isent-mcp/commit/011d34a46a8006cc00c95ea53341d463d5f6dca3))

## [1.2.0](https://github.com/isent-dev/isent-mcp/compare/v1.1.1...v1.2.0) (2026-12-15)


### Features

* Enable the optional `receiving` group to list and read inbound mail. Attachments are metadata only. Enable `emails` to simulate events with a test key without a domain restriction. ([#9](https://github.com/isent-dev/isent-mcp/issues/9)) ([8f925fa](https://github.com/isent-dev/isent-mcp/commit/8f925fa2ba8043346d70480db3dd4ee09fc10c6b))

## [1.1.1](https://github.com/isent-dev/isent-mcp/compare/v1.1.0...v1.1.1) (2026-12-15)


### Bug Fixes

* **events:** Report partial automation acceptance in MCP ([4a90e24](https://github.com/isent-dev/isent-mcp/commit/4a90e24e9a11b3668018470ea33fdf30a871bc0b))

## [1.1.0](https://github.com/isent-dev/isent-mcp/compare/v1.0.0...v1.1.0) (2026-12-12)


### Features

* expose signed-in workspaces over stdio ([#5](https://github.com/isent-dev/isent-mcp/issues/5)) ([2741109](https://github.com/isent-dev/isent-mcp/commit/274110902da36336b543a3e7b9e81bf6745fb91c))

## 1.0.0 (2026-12-10)


### Features

* first release of isent-mcp ([5f75c71](https://github.com/isent-dev/isent-mcp/commit/5f75c7143f4c46a1efe6c4f4fc658eafffc314cb))


### Bug Fixes

* avoid polynomial regex in OpenAPI path parameter replacement ([#3](https://github.com/isent-dev/isent-mcp/issues/3)) ([fef990b](https://github.com/isent-dev/isent-mcp/commit/fef990b5256995949b6c88783058fb00d406a50f))
* **deps:** Use the scoped Node SDK and commit the Bun lockfile ([#4](https://github.com/isent-dev/isent-mcp/issues/4)) ([b7a3f14](https://github.com/isent-dev/isent-mcp/commit/b7a3f147b2ccd4c81c2034dfac834fce3a1d6606))

## Changelog
