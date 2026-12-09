export const rankActions = {
  advance: 'Advance', lose: 'Eliminate', win: 'Win', retry: 'Retry this race',
  final: 'Jump to final race', skip: 'Skip next race', back: 'Go back one race', restart: 'Restart the run'
};

export function bindManualRaces(container, source) {
  function render() {
    let races;
    try { races = JSON.parse(source.value); } catch { container.replaceChildren(); return; }
    if (!Array.isArray(races) || races.some(race => !Array.isArray(race?.bands))) {
      container.replaceChildren();
      return;
    }

    function update(redraw) {
      source.value = JSON.stringify(races, null, 2);
      source.dispatchEvent(new Event('input', { bubbles: true }));
      if (redraw) render();
    }

    function button(text, action) {
      const control = document.createElement('button');
      control.type = 'button';
      control.className = 'btn';
      control.textContent = text;
      control.onclick = () => { action(); update(true); };
      return control;
    }

    function field(text, value, onChange, type = 'text') {
      const label = document.createElement('label');
      label.append(text + ' ');
      const input = document.createElement('input');
      input.type = type;
      if (type === 'checkbox') input.checked = !!value;
      else input.value = value;
      input.oninput = () => {
        onChange(type === 'checkbox' ? input.checked : input.value);
        update(false);
      };
      label.append(input);
      return label;
    }

    const cards = races.map((race, index) => {
      const group = document.createElement('fieldset');
      const title = document.createElement('legend');
      title.textContent = `Race ${index + 1}`;
      const fieldRow = document.createElement('div');
      fieldRow.className = 'field-row';
      const remove = button('Remove race', () => races.splice(index, 1));
      remove.disabled = races.length < 2;
      fieldRow.append(
        field('Marbles', race.racers, value => { race.racers = value; }),
        field('Pin marbles', race.pinned, value => { race.pinned = value; }, 'checkbox'),
        remove
      );
      group.append(title, fieldRow);
      for (const [bandIndex, band] of race.bands.entries()) {
        const row = document.createElement('div');
        row.className = 'field-row';
        const remaining = bandIndex === race.bands.length - 1;
        const action = document.createElement('select');
        action.setAttribute('aria-label', `Action for rank band ${bandIndex + 1} in race ${index + 1}`);
        action.append(...Object.entries(rankActions).map(([value, text]) => new Option(text, value)));
        action.value = band.action;
        action.onchange = () => { band.action = action.value; update(false); };
        if (remaining) row.append('Remaining ranks');
        else row.append(field('Through rank', band.through, value => { band.through = value; }));
        row.append(action);
        if (!remaining) {
          row.append(field('Pin rank', band.pinned, value => { band.pinned = value; }, 'checkbox'),
            button('Remove band', () => race.bands.splice(bandIndex, 1)));
        }
        group.append(row);
      }
      group.append(button('Add rank band', () => {
        const previous = Number(race.bands.at(-2)?.through) || 0;
        race.bands.splice(Math.max(0, race.bands.length - 1), 0, { through: previous + 1, action: 'advance' });
      }));
      return group;
    });
    const add = button('Add race', () => races.push({
      racers: 24, bands: [{ through: 1, action: 'advance' }, { through: 'all', action: 'lose' }]
    }));
    add.disabled = races.length >= 100;
    container.replaceChildren(...cards, add);
  }

  source.addEventListener('change', render);
  return render;
}
