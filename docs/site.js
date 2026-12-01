const choices = document.querySelectorAll('.choice');
const preview = document.querySelector('#preview');
const image = preview.querySelector('img');

function selectFeature(choice) {
  for (const item of choices) {
    if (item === choice) item.setAttribute('aria-current', 'true');
    else item.removeAttribute('aria-current');
  }

  const title = choice.querySelector('b').textContent;
  document.querySelector('#detail').textContent = choice.querySelector('span').textContent;
  image.alt = title;
  image.src = choice.href;
  preview.href = choice.href;
  document.querySelector('#full').href = choice.href;
  document.querySelector('#caption').textContent = title;
}

selectFeature(choices[0]);
for (const choice of choices) {
  choice.addEventListener('click', event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    selectFeature(choice);
  });
}
