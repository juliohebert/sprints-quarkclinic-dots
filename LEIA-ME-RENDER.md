# Quadro de retrospectiva — Render gratuito + Neon: checklist para quem cria as contas

Este repositório contém **só** o quadro de retrospectiva (código, testes e configuração). Não contém o painel do Jira, dados do projeto, `.env`, tokens nem senhas. **Nenhum valor secreto deve ser escrito em arquivo do repositório nem enviado por chat**: eles são digitados só no painel do Render (e a string de conexão é copiada do console do Neon).

Arranjo decidido pelo PO: **serviço web no plano gratuito do Render** + **banco no Neon** (contas/hashes de senha e quadros). Não há Postgres do Render neste blueprint.

## 0. Decisões que precisam estar tomadas antes (quem decide: PO)

| # | Decisão | Por que importa |
|---|---|---|
| 0 | Login por **senha** (`AUTH_MODE=password`, padrão do blueprint) ou por **provedor da empresa** (`oidc`, seção 2B) | Senha: nós guardamos hash no banco, sem 2º fator e sem e-mail de recuperação. Provedor: MFA/SSO do provedor. Ver seção 10 |
| 1 | **Banco Neon**: projeto **dedicado** a este quadro (recomendado) ou o banco que o painel já usa | O serviço na internet recebe a string de conexão; com o banco do painel, um vazamento exporia também os dados do Jira. Seção 3 |
| 2 | Domínio(s) de e-mail da empresa (`ALLOWED_EMAIL_DOMAINS`; no modo `oidc` também `ALLOWED_EMAILS`) | No modo senha só se cria conta para esses domínios |
| 3 | Quem são os facilitadores | Modo senha: grupo "facilitador" de cada conta (painel `/retro/admin`). Modo `oidc`: `RETRO_FACILITATORS`. Só eles criam, encerram, reabrem e moderam quadros |
| 4 | **Quem é o primeiro administrador** e quem tem acesso aos painéis do Render e do Neon | Acesso ao painel dá acesso aos dados e aos segredos. Não existe conta padrão |
| 5 | Nome dos autores nos cartões: visíveis (padrão) ou anônimos | O facilitador alterna por quadro |
| 6 | Retenção: por quanto tempo os quadros ficam e quem apaga | Não há expurgo automático (seção 8) |
| 7 | Região: a do Render mais próxima da do projeto Neon (o Render não tem região no Brasil) | Latência entre serviço e banco; dado pessoal fica nesse país |
| 8 | Domínio: `*.onrender.com` ou domínio próprio | Define `PUBLIC_BASE_URL` |
| 9 | Aceitar as limitações do plano gratuito (seção 9): primeira abertura lenta depois de ocioso, sem Shell, sem SLA | Para uso contínuo do time, avalie plano pago |

## 1. Repositório privado (fora do Render)

1. Crie um repositório **privado e vazio** (GitHub, GitLab ou Bitbucket).
2. Envie para ele o conteúdo da pasta `retro-render-package` **exatamente como está** (veja `MANIFEST.sha256`; nada além disso).
3. Confira no repositório que **não** existem `.env`, `.local-data`, `node_modules` nem arquivos do painel do Jira.

## 2. Login

**Modo senha (padrão do blueprint): nada a configurar aqui.** Siga para a seção 3.

### 2B. Alternativa: provedor de login da empresa (`AUTH_MODE=oidc`, exemplo: Google Workspace)

No painel do Render troque `AUTH_MODE` para `oidc` e acrescente `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `ALLOWED_EMAIL_DOMAINS` (ou `ALLOWED_EMAILS`) e `RETRO_FACILITATORS`; remova `BOOTSTRAP_ADMIN_*` (não valem no modo `oidc`).

1. Console do Google Cloud → projeto da empresa → **APIs e serviços → Tela de consentimento OAuth**: tipo **Interno**.
2. **Credenciais → ID do cliente OAuth → Aplicativo da Web**.
3. **URIs de redirecionamento autorizados**: `https://<seu-host>/auth/callback` (mesmo host de `PUBLIC_BASE_URL`; https; sem barra final). Escopos usados: `openid email profile`.

## 3. Neon: projeto dedicado e tabela (uma vez, feito pelo dono da conta)

1. No console do Neon crie um **projeto novo e dedicado** ao quadro (região próxima à do Render). Não reutilize o banco do painel do Jira, nem o de desenvolvimento.
2. Copie a **string de conexão** do console (botão *Connect*). Use o endereço **pooled** (`-pooler`) ou o direto; ambos funcionam (cada operação é uma única instrução SQL). Ela traz `sslmode=require`: **mantenha**. Sem TLS o servidor recusa subir (`tls_obrigatorio`); o certificado é sempre verificado.
3. No **SQL Editor** do Neon (autenticado pela sua conta) execute o conteúdo de `hosting/sql/001_armazenamento_objetos.sql` (cria só a tabela `armazenamento_objetos`; nada destrutivo). **Criar tabela/schema em banco remoto é uma operação de DDL: faça só com a sua autorização expressa.** O código não cria tabela sozinho e não há migration nova (contas ficam nas chaves `auth/v1/...` da mesma tabela).
4. (Opcional, mais seguro) Em vez do papel padrão do Neon, crie um papel só para o quadro com permissão de `SELECT, INSERT, UPDATE` nessa tabela e use a string dele no `DATABASE_URL`.
5. Opcional: confira a conexão **no seu computador**, em terminal próprio: `DATABASE_URL='<string do Neon>' node hosting/check-db.mjs` → "Banco acessível e tabela armazenamento_objetos presente". (Só lê. Digitar a string no terminal a deixa no histórico da sessão: use `HISTCONTROL=ignorespace` e um espaço antes do comando, ou pule este passo; o log do primeiro deploy também mostra se o banco respondeu.)

## 4. Render: Blueprint

1. Painel do Render → **New → Blueprint** → conecte o repositório privado.
2. Revise o que o Render mostra (`render.yaml`): **1 serviço web, plano `free`, sem banco do Render**, `autoDeploy: false`.
3. Preencha as variáveis pedidas (marcadas "sync: false"). Tabela abaixo.
4. **Antes de criar**, faça a seção 4A para obter os dois valores `BOOTSTRAP_ADMIN_*`.
5. Crie o Blueprint e depois **Manual Deploy**. Sem configuração completa o servidor não sobe de propósito (mostra no log só os **nomes** das variáveis que faltam).

### Variáveis e domínios (nenhum valor secreto neste arquivo)

| Variável | Quem preenche | Valor / origem |
|---|---|---|
| `PUBLIC_BASE_URL` | você | `https://<nome-do-serviço>.onrender.com` (ou domínio próprio). Confira o endereço real no painel: se o nome já existia, o Render acrescenta um sufixo, e é este endereço que vale |
| `DATABASE_URL` | você | string de conexão do Neon (seção 3), só no painel do Render |
| `AUTH_MODE` | blueprint | `password` (ou `oidc`) |
| `ALLOWED_EMAIL_DOMAINS` | você | domínio(s) separados por vírgula (decisão 2) |
| `BOOTSTRAP_ADMIN_EMAIL` | você | e-mail do primeiro administrador (seção 4A); **remover depois do primeiro acesso** |
| `BOOTSTRAP_ADMIN_CODE_HASH` | você | **hash** do código, impresso pelo comando `bootstrap-code` (nunca o código); **remover depois** |
| `BOOTSTRAP_ADMIN_NAME` | você (opcional) | nome de exibição do primeiro administrador (padrão "Administrador") |
| `SESSION_SECRET` | Render | gerado automaticamente; não copie para lugar nenhum |
| `PASSWORD_PEPPER` | Render | gerada automaticamente; **diferente** de `SESSION_SECRET`; nunca copie, nunca troque (trocar invalida todas as senhas) |
| `DATABASE_CONNECT_TIMEOUT_MS` | blueprint | `20000`: tolera o Neon acordando |
| `HOSTED_STORE` | blueprint | `postgres` |
| `NODE_VERSION` | blueprint | `22` |
| `DATABASE_PRIVATE_NETWORK` | — | **não use** com Neon (só vale para banco em rede privada sem ponto no nome; host do Neon sempre exige TLS) |
| `ALLOWED_EMAILS` / `RETRO_FACILITATORS` / `OIDC_ISSUER` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | você (só `oidc`) | seção 2B |
| `PORT` | Render | definido pelo Render; não precisa preencher |

Endereços envolvidos: o serviço (`PUBLIC_BASE_URL`), o Neon (host da string de conexão), e o quadro por sprint (`<PUBLIC_BASE_URL>/retro/<id da sprint>`); no modo `oidc`, também o retorno `<PUBLIC_BASE_URL>/auth/callback`. Páginas do modo de contas: `/auth/login`, `/auth/account`, `/retro/admin`.

## 4A. Primeiro administrador sem Shell (modo senha) — sem conta padrão e sem endpoint aberto

O plano gratuito do Render **não tem Shell nem SSH**. Por isso o primeiro administrador é criado por um **código secreto gerado no seu computador**; só o **hash** dele vai para o Render:

1. No seu computador (nenhuma rede, nenhum banco): `node hosting/admin.mjs bootstrap-code --email <e-mail do administrador> --url https://<endereço-do-serviço>`
2. O comando imprime duas variáveis e um **link secreto**:
   - `BOOTSTRAP_ADMIN_EMAIL=<e-mail>` e `BOOTSTRAP_ADMIN_CODE_HASH=<64 caracteres>`: cadastre os dois no painel do Render. O hash sozinho não permite entrar (o código tem 256 bits e nunca esteve no servidor).
   - O **link** (`https://…/auth/set-password#t=…`): fica **só no seu terminal**. Não o envie por chat, e-mail ou repositório.
3. Faça o deploy. Na subida, **se não existir administrador ativo**, o servidor cria uma conta de administrador **pendente e sem senha** com esse hash. O log mostra "primeiro administrador: conta pendente criada" (sem nenhum valor secreto). Se o Neon estiver acordando, ele tenta de novo por até ~1 minuto; se o log disser "banco indisponível", confira `DATABASE_URL` e reinicie.
4. Abra o **link secreto no seu navegador** e escolha a sua senha (12 caracteres ou mais; o navegador não envia o código ao servidor na barra de endereço; a página o apaga dela). O código vale uma única vez.
5. Entre em `/auth/login`, **remova `BOOTSTRAP_ADMIN_EMAIL` e `BOOTSTRAP_ADMIN_CODE_HASH` do painel** (com administrador ativo elas são ignoradas, mas não devem ficar) e crie as demais contas em `/retro/admin`: o painel mostra um **link de convite de uso único** (24 h) que o administrador entrega à pessoa por canal privado; ela escolhe a própria senha.
6. Recomenda-se **pelo menos 2 administradores** (convide o segundo logo no início).
7. **Se o código se perder antes de usar:** gere outro (`bootstrap-code`), troque `BOOTSTRAP_ADMIN_CODE_HASH` no painel e reinicie: o convite pendente é rearmado. **Se o único administrador perder a senha** (sem outro admin): rode `bootstrap-code` de novo e cadastre as variáveis; só vale se não houver nenhum administrador *ativo*. Com admin ativo que perdeu a senha, outro administrador gera o link em `/retro/admin` ("Redefinir"); como último recurso o dono pode rodar, **no próprio computador**, `node hosting/admin.mjs issue-link --email <e-mail>` com `DATABASE_URL` do Neon, `PASSWORD_PEPPER` e `AUTH_MODE=password` exportados (exige copiar a pimenta do painel; faça só em máquina de confiança).

Proteções: senha de 12 a 128 caracteres (sem regras de composição; recusa senhas comuns e as que contêm nome/e-mail); hash `scrypt` com sal próprio e "pimenta" (`PASSWORD_PEPPER`); 5 erros bloqueiam a conta por 15 min (dobra a cada rodada, máximo 4 h; o bloqueio fica no banco e sobrevive a reinícios); limite por endereço de rede (em memória); trocar a senha, mudar o grupo ou desativar a conta derruba as sessões abertas. Ninguém é administrador sem ter o código ou ser promovido por um administrador.

## 5. Primeiro deploy e testes de aceite

1. Painel do serviço → **Manual Deploy → Deploy latest commit**. A primeira subida demora; no log aparece a mensagem do primeiro administrador.
2. `https://<host>/healthz` responde `{"ok":true}` (não consulta o banco).
3. Sem login, `https://<host>/api/retro/1` responde **401** e `https://<host>/retro/1` redireciona ao login.
4. Abra o link secreto (seção 4A), defina a senha e entre. Senha errada mostra sempre a mesma mensagem genérica.
5. Crie uma conta de teste de **outro domínio**: deve ser recusada. Erre a senha 5 vezes numa conta de teste: bloqueio temporário.
6. Crie um quadro de teste (ex.: sprint `1`), adicione cartões, vote, encerre. **Apague o quadro de teste** (seção 8).
7. Confirme que o serviço não responde em `/index.html`, `/dados.js`, `/.env` (todos 404).
8. Espere ~20 minutos sem acessar, abra de novo e confira o comportamento de "acordar" (seção 9): a sessão continua válida.

## 6. Ligar o painel ao quadro

No painel local do Jira (não neste repositório): definir `RETRO_BOARD_URL_TEMPLATE=https://<host>/retro/{id}` no `.env` e reiniciar o painel (depende de autorização do PO).

## 7. Higiene de segurança

- Acesso aos painéis do Render e do Neon só a quem precisa, com autenticação em dois fatores.
- `DATABASE_URL`, `PASSWORD_PEPPER` e (modo `oidc`) `OIDC_CLIENT_SECRET` ficam **só** no Render. Se a string do Neon vazar, rotacione a senha do papel no Neon e atualize a variável.
- Derrubar todas as sessões: troque `SESSION_SECRET` (as pessoas entram de novo; as senhas continuam valendo). **Não** troque `PASSWORD_PEPPER`: todas as senhas deixam de funcionar.
- O banco guarda só hash, grupo, estado e contadores de bloqueio; sem a pimenta (só no Render) um vazamento do banco não permite testar senhas.
- Logs do Render: o servidor não registra senhas, textos de cartões nem e-mails; mensagens do primeiro administrador são fixas.
- Desligar rápido: **Suspend** no serviço web (os dados ficam no Neon). Apagar de vez: remover o serviço e o projeto Neon (irreversível).

## 8. Retenção e apagamento (manual; decisão do PO)

Não existe expurgo automático. No **SQL Editor** do Neon:

```sql
DELETE FROM armazenamento_objetos WHERE ambiente = 'real' AND chave = 'retro/v1/<id da sprint>';
```

Listar quadros: `SELECT chave, atualizado_em FROM armazenamento_objetos WHERE chave LIKE 'retro/v1/%' ORDER BY atualizado_em;`

Retenção de backup do Neon (restauração para um ponto no tempo) depende do plano do Neon [não verificado]: apagar no banco não apaga imediatamente as cópias antigas.

## 9. Render gratuito: limitações e "Cold start" (valores do Render não verificados aqui; confirme no painel)

- **O serviço dorme** depois de cerca de 15 minutos sem requisições. O primeiro acesso depois disso espera o serviço subir (da ordem de dezenas de segundos; o Render mostra uma página de espera). O `/healthz` não toca no banco, então a subida não depende do Neon.
- **O Neon também dorme** (computação suspensa quando ocioso) e acorda na primeira consulta, com atraso de alguns segundos. O driver espera até 20 s por conexão e tenta de novo; a primeira ação depois de muito tempo parado pode demorar.
- **O que sobrevive a dormir/reiniciar:** contas, senhas, bloqueios por tentativas e quadros (estão no Neon); **sessões abertas** (cookie selado com `SESSION_SECRET`, sem estado no servidor). **O que não sobrevive:** o limite de tentativas por endereço de rede (em memória) volta a zero — o bloqueio por conta continua valendo.
- **Quadro aberto mantém o serviço acordado** (o navegador consulta o quadro periodicamente) [comportamento do código: consulta a cada 10 s com a aba visível; o prazo exato do Render não verificado]. Isso também mantém o Neon acordado e consome as horas de computação gratuitas dele [limite não verificado].
- **Sem Shell, SSH, disco persistente ou tarefas agendadas** no plano gratuito: por isso o primeiro admin usa a seção 4A e o banco é externo.
- **CPU pequena:** o `scrypt` das senhas pode demorar vários segundos por login nessa CPU [não medido no Render]. Há limite de hashes simultâneos para o serviço não travar. Se ficar lento, é decisão do PO subir de plano; **não reduza o custo do hash** sem revisão de segurança.
- **Horas gratuitas** por mês do serviço: confira o limite no painel (não verificado).
- **Sem SLA nem suporte**; o Render pode suspender serviços gratuitos. Não use para dados que não possam ficar indisponíveis.

## 10. Senha própria × provedor de login

| Critério | Senha própria (`password`) | Provedor (`oidc`) |
|---|---|---|
| Quem guarda a credencial | nós (hash no Neon) | o provedor |
| 2º fator, SSO, revogação ao desligar pessoa | **não tem** (hoje) | do provedor |
| Recuperação | link de uso único emitido por administrador (sem e-mail automático) | do provedor |
| Esforço/risco de operar | maior: bloqueio, limites, pimenta, convites | menor, mas exige console do provedor |

Recomendação técnica: senha é aceitável para um quadro interno pequeno; a médio prazo prefira `oidc` com MFA ou acrescente TOTP. Revisão de segurança independente recomendada antes do uso amplo (não feita).

## 11. O que este pacote NÃO faz

Não publica nada sozinho (não há script de deploy), não cria contas, serviços ou bancos, não conecta ao Neon sozinho, não cria tabela, não envia dados do Jira e não tem backup próprio (use o do Neon, conforme o plano).
