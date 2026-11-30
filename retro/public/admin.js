// Administração de contas (só para o grupo "admin"). Todo texto de usuário entra por textContent.
const tbody = document.querySelector('#users tbody');
const message = document.getElementById('message');
const inviteBox = document.getElementById('invite');
const linkOut = document.getElementById('link');
const groupNames = {admin: 'Administrador', facilitator: 'Facilitador', member: 'Participante'};
const statusNames = {active: 'Ativa', pending: 'Aguardando a pessoa definir a senha', disabled: 'Desativada'};
const errors = {user_exists: 'Já existe uma conta com esse e-mail.', invalid_email: 'E-mail inválido.', domain_not_allowed: 'Esse domínio de e-mail não tem permissão.', invalid_name: 'Informe um nome de 1 a 80 caracteres.',
  invalid_groups: 'Grupo inválido.', last_admin: 'Não dá para remover ou desativar o último administrador ativo.', no_password: 'A pessoa ainda não definiu a senha: gere um novo link.', forbidden: 'Você não tem permissão.', busy: 'Servidor ocupado.'};

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
async function api(method, path, body) {
  const response = await fetch(path, {method, credentials: 'same-origin', cache: 'no-store', headers: method === 'POST' ? {'x-retro': '1', 'Content-Type': 'application/json'} : {}, body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined});
  if (response.status === 401) { location.assign('/auth/login?return_to=' + encodeURIComponent('/retro/admin')); return {status: 401, data: {}}; }
  return {status: response.status, data: await response.json().catch(() => ({}))};
}
function showLink(link) {
  linkOut.textContent = link;
  inviteBox.hidden = false;
}
function button(label, action, className) {
  const node = el('button', label, className ?? 'ghost');
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}
async function act(path, body, needsLink) {
  message.textContent = '';
  const result = await api('POST', path, body);
  if (result.status >= 400) { message.textContent = errors[result.data.error] ?? 'Não foi possível concluir.'; return; }
  if (needsLink && result.data.inviteLink) showLink(result.data.inviteLink); else inviteBox.hidden = true;
  await load();
}
function row(user) {
  const tr = el('tr');
  const person = el('td');
  person.append(el('strong', user.name), el('br'), el('span', user.email, 'muted'));
  const groups = el('td', user.groups.map((group) => groupNames[group] ?? group).join(', '));
  const state = el('td', statusNames[user.status] ?? user.status);
  if (user.lockedUntil && user.lockedUntil > Date.now()) state.append(el('br'), el('span', 'Bloqueada por tentativas até ' + new Date(user.lockedUntil).toLocaleTimeString('pt-BR'), 'muted'));
  const last = el('td', user.lastLoginAt ? new Date(user.lastLoginAt).toLocaleString('pt-BR') : '—');
  const actions = el('td', null, 'row-actions');
  const base = '/api/admin/users/' + user.keyId + '/';
  actions.append(button(user.status === 'pending' ? 'Novo link' : 'Redefinir senha', () => act(base + 'reset', {}, true)));
  if (user.status === 'disabled') actions.append(button('Reativar', () => act(base + 'enable', {})));
  else actions.append(button('Desativar', () => { if (confirm('Desativar esta conta? A pessoa perde o acesso agora.')) act(base + 'disable', {}); }, 'ghost danger'));
  if (user.failed > 0 || user.lockedUntil) actions.append(button('Desbloquear', () => act(base + 'unlock', {})));
  for (const group of ['admin', 'facilitator', 'member']) {
    if (!(user.groups.length === 1 && user.groups[0] === group)) actions.append(button('Tornar ' + groupNames[group].toLowerCase(), () => act(base + 'groups', {groups: [group]})));
  }
  tr.append(person, groups, state, last, actions);
  return tr;
}
async function load() {
  const result = await api('GET', '/api/admin/users');
  if (result.status === 403) { document.querySelector('main').replaceChildren(el('p', 'Só administradores acessam esta página.')); return; }
  tbody.replaceChildren(...(result.data.users ?? []).map(row));
}
document.getElementById('create').addEventListener('submit', async (event) => {
  event.preventDefault();
  await act('/api/admin/users', {email: document.getElementById('email').value, name: document.getElementById('name').value, groups: [document.getElementById('group').value]}, true);
  event.target.reset();
});
document.getElementById('copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(linkOut.textContent); message.textContent = ''; } catch { message.textContent = 'Copie o link manualmente.'; }
});
await load();
