# Fitch Pi changelog

## [Unreleased]

### Fixed

- The schema benchmark uses portable form-data types instead of requiring Bun globals in Node.
- `coerce` and `parse` now restore optional nulls required by sibling constraints such as `dependentRequired` and `oneOf` the same way for inline schemas and `$ref` targets.
- Fixed `$ref` coercion (`dropOptionalNulls` and `coerceTypes`), implicit-object `additionalProperties` conversion, optional `undefined` property annotation parity in `annotateObject`, union discriminator tag checks in `Explainer.unionTag`, and `Uint8Array`/TypedArray byte comparison in `deepEqual`.
- Fixed `coerce` and `parse` converting an optional `null` inside an `anyOf`/`oneOf` branch into a value (`"null"` for a string) instead of dropping it, without breaking enclosing `oneOf`, `allOf`, or sibling constraints. A schema that accepts the value as it is keeps its nulls, and reusable validators now clear recursion scratch state even if pass 1 throws.
