// Páginas de senha (definir pela primeira vez / redefinir, e trocar a própria senha). Nada de HTML montado a partir de dados.
const page = document.body.dataset.page;
const form = document.getElementById('form');
const message = document.getElementById('message');
const done = document.getElementById('done');
const reasons = {
  too_short: 'A senha precisa ter pelo menos 12 caracteres.', too_long: 'A senha pode ter no máximo 128 caracteres.', too_common: 'Essa senha é muito comum. Use uma frase só sua.',
  contains_identity: 'A senha não pode conter o seu nome ou e-mail.', same_password: 'A nova senha precisa ser diferente da atual.', invalid: 'A senha tem caracteres inválidos.'
};
const errors = {invalid_token: 'Este link não vale mais (usado ou vencido). Peça um novo a quem administra o quadro.', invalid_current: 'A senha atual não confere.', rate_limited: 'Muitas tentativas. Aguarde alguns minutos.', busy: 'Servidor ocupado. Tente de novo em instantes.'};

async function post(path, body) {
  const response = await fetch(path, {method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: {'x-retro': '1', 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  return {status: response.status, data: await response.json().catch(() => ({}))};
}

let token = '';
if (page === 'set-password') {
  const match = location.hash.match(/^#t=([A-Za-z0-9._-]{40,100})$/);
  token = match ? match[1] : '';
  history.replaceState(null, '', location.pathname); // tira o token da barra de endereço
  if (!token) { message.textContent = errors.invalid_token; form.hidden = true; }
}

form?.addEventListener('submit', async (event) => {
  event.preventDefault();
  message.textContent = '';
  const password = document.getElementById('password').value;
  if (password !== document.getElementById('again').value) { message.textContent = 'As duas senhas não são iguais.'; return; }
  const result = page === 'set-password'
    ? await post('/auth/set-password', {token, password})
    : await post('/auth/change-password', {current: document.getElementById('current').value, next: password});
  if (result.status === 200) {
    form.reset();
    form.hidden = true;
    done.hidden = false;
    return;
  }
  message.textContent = reasons[result.data.reason] ?? errors[result.data.error] ?? 'Não foi possível salvar a senha.';
});

document.getElementById('logout')?.addEventListener('click', async () => {
  await fetch('/auth/logout', {method: 'POST', credentials: 'same-origin', headers: {'x-retro': '1'}});
  location.assign('/auth/login');
});
