# AGENTS.md — regras para agentes neste repo

## Repo
- App real: `volumes/lembrador-contas/` (Bun + Express + React/Vite).
- Raiz do repo é só orquestração (docker-compose, docs). Não há código na raiz.
- Branch principal: `master`. PRs via `gh`, com branch `fix/...` ou `feat/...`.

## Testes — como rodar
```bash
cd volumes/lembrador-contas
bun install --frozen-lockfile
bun run build        # build:client + lint + typecheck + test
```

- `bun run test` = `bun test` (sem `cross-env`). Não reintroduzir `cross-env`: o preload em `src/__tests__/setup.js` já define `SESSION_SECRET` por padrão.
- Baseline atual: **376 pass, 0 fail** (38 arquivos). Se um `bun test` direto passa e `bun run test` falha, suspeite de shim/spawn do `cross-env` (EPERM em `mkdtemp` no `%TEMP%`), não do código.
- Testes que precisam de diretório temporário: usar base local `src/__tests__/.tmp/` via `import.meta.dir` — **nunca** `os.tmpdir()`. Limpar com `if (dir) fs.rmSync(dir, { recursive: true, force: true })` para não quebrar no `afterEach` quando o `beforeEach` falhou. `.tmp/` está no `.gitignore`.

## Criar / editar PRs — NÃO usar `--body` inline no PowerShell
- PowerShell interpreta backticks (`` ` ``) em strings entre aspas duplas como escape, quebrando markdown: `` `bun` `` vira `\bun`, fences `` ``` `` viram `\\\\\\`, etc. A descrição do PR #31 chegou quebrada exatamente assim.
- **Sempre** escrever o corpo em arquivo e usar:
  ```bash
  gh pr create --body-file <arquivo.md> ...
  gh pr edit <numero> --body-file <arquivo.md>
  ```
- Depois de criar/editar, **verificar** com `gh pr view <numero> --json body` e ler o corpo retornado. Se houver `\b`, `\r` ou fences quebradas, corrigir com `--body-file` de novo.
- Arquivos temporários de PR (`*.json`, `pr-body.md`) são descartáveis: apagar após uso e não comitar.
- Antes de push: `git status --short` deve mostrar só os arquivos pretendidos. Commit com mensagem convencional (`fix(...)` / `feat(...)`).

## Verificação obrigatória antes de abrir PR
1. `bun install --frozen-lockfile` (se `package.json`/`bun.lock` mudou).
2. `bun run build` (ou, no mínimo, `bun run test`).
3. `git diff --stat` para revisar o escopo.
