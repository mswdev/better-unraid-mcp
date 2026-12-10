# Code Style

## Method Size & Complexity

These are **hard limits**, not guidelines:
- **MAXIMUM 25 lines per method** (excluding blank lines and closing braces).
- **MAXIMUM 2 levels of control flow nesting** per method. If you need a third level, extract a method.
- **MAXIMUM 3 parameters** per method. Beyond that, introduce a named parameter object or rethink the design — never pack unrelated values into an anonymous tuple or array just to bypass the parameter count.

## YOU MUST USE EARLY RETURNS OVER DEEP NESTING

Guard clauses go at the top. The happy path reads straight down.

## Naming Conventions

Names should be **descriptive and unambiguous**. A reader should never have to look at a method body to understand what it does. Avoid abbreviations.

- **Classes/Interfaces**: PascalCase — nouns (`DatabaseSDK`, `InvoiceCalculator`, `ClaimValidator`)
- **Enums**: PascalCase with UPPER_SNAKE values (`Status.IN_REVIEW`)
- **Methods/Functions**: camelCase — verbs (`getUserById`, `approveRequest`, `calculateTotal`)
- **Booleans**: prefix with `is`, `has`, `can`, `should` (`isEligible`, `hasAccess`)
- **Collections**: pluralize (`users`, `activeOrders`, `pendingItems`)
- **Constants**: UPPER_SNAKE_CASE (`ALGORITHM`, `KEY_LENGTH`, `MAX_RETRY_COUNT`)
- **Files**: PascalCase for classes (`UnraidClient.ts`), camelCase/kebab-case for utils (`get-system-info.ts`)

## General Rules

- **DO NOT EVER USE `any` types** — Use proper typing or `unknown` with type guards.
- **ALWAYS USE `async/await`** over raw Promises.
- **One export per file** for classes/processors; named exports for utils/types.
- **NO MAGIC NUMBERS EVER** — ALWAYS EXTRACT TO A NAMED CONSTANT.

## Comments

- Don't write comments or JSDoc in any file. Names, types, and tests explain the code, and the reason for a change goes in the commit message. Comments go stale and later sessions follow them over the code.
- Tool directives such as `biome-ignore`, `@ts-expect-error`, and linter-required unsafe/FFI invariant markers (such as `// SAFETY:`) are not comments.
- Never put a ticket number in code.
- Comments written before this rule stay until the code they describe changes. When an edit makes one inaccurate, delete it rather than rewrite it.

## Linting

Biome — run `npm run lint` (check) and `npm run format` (write). Config in `biome.json`.
