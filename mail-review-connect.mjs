const site = 'https://mail-review-deck.egga22.chatgpt.site/';
const params = new URLSearchParams(location.search);
const challenge = params.get('challenge');
const state = params.get('state');
const valid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const button = document.getElementById('connect');
const status = document.getElementById('status');

if (!valid(challenge) || !valid(state)) {
  button.disabled = true;
  status.textContent = 'Start the connection from Mail Review.';
}

button.onclick = async () => {
  button.disabled = true;
  try {
    if (!window.HyperTimerCloud.hasSession()) throw new Error('Sign in to Hyper-Timer, then return and try again.');
    const { grant } = await window.HyperTimerCloud.wheel('mail-review-grant', { challenge });
    location.replace(site + '#' + new URLSearchParams({ state, grant }));
  } catch (error) {
    status.textContent = error.message;
    button.disabled = false;
  }
};
