import { requestModels, savedSettings, saveSettings } from './model-settings.js';

const $ = id => document.getElementById(id);
const sizes = ['short', 'long'];
const effortNames = {
  none: 'Без рассуждений', minimal: 'Минимальный', low: 'Низкий', medium: 'Средний',
  high: 'Высокий', xhigh: 'Очень высокий', max: 'Максимальный',
};

export function createSettingsView() {
  const panel = $('settings-panel');
  const form = $('settings-form');
  const status = $('settings-status');
  const retry = $('retry-settings');
  let providers = [];
  let defaults;
  let generation = 0;

  const chosenProvider = size => providers.find(item => item.provider === $(size + '-provider').value);

  function fillModels(size, wanted) {
    const { models } = chosenProvider(size);
    const select = $(size + '-model');
    select.replaceChildren(...models.map(item => new Option(item.name, item.model)));
    select.value = models.some(item => item.model === wanted) ? wanted : models[0].model;
  }

  function fillEfforts(size, wanted) {
    const { efforts } = chosenProvider(size).models.find(item => item.model === $(size + '-model').value);
    const select = $(size + '-effort');
    select.replaceChildren(...efforts.map(effort => new Option(effortNames[effort], effort)));
    select.value = [wanted, defaults[size].effort].find(effort => efforts.includes(effort)) ?? efforts[0];
  }

  function show(settings) {
    const chosen = Object.fromEntries(sizes.map(size => [size, { provider: 'codex', ...(settings[size] ?? defaults[size]) }]));
    for (const { provider, model, effort } of Object.values(chosen)) {
      // Keep a saved model visible after its provider stops listing it.
      const { models } = providers.find(item => item.provider === provider);
      if (!models.some(item => item.model === model)) {
        models.push({ model, name: model + ' (нет в списке)', efforts: [effort] });
      }
    }
    for (const size of sizes) {
      const { provider, model, effort } = chosen[size];
      $(size + '-provider').replaceChildren(...providers.map(item => {
        const option = new Option(item.name + (item.error ? ' — недоступен' : ''), item.provider);
        option.disabled = Boolean(item.error);
        return option;
      }));
      $(size + '-provider').value = provider;
      fillModels(size, model);
      fillEfforts(size, effort);
    }
  }

  async function save(settings) {
    try {
      await saveSettings(settings);
      status.textContent = 'Сохранено. Действует со следующего запроса.';
    } catch (error) {
      status.textContent = 'Не удалось сохранить настройки. ' + error.message;
    }
  }

  async function load() {
    const current = ++generation;
    form.hidden = true;
    retry.hidden = true;
    status.textContent = 'Загружаю список моделей…';
    try {
      const [reply, settings] = await Promise.all([requestModels(), savedSettings()]);
      if (current !== generation) return;
      providers = reply.providers;
      for (const item of providers) item.models = item.models.filter(model => model.efforts.length);
      defaults = reply.defaults;
      show(settings);
      form.hidden = false;
      status.textContent = providers.map(item => item.error).filter(Boolean).join(' ');
    } catch (error) {
      if (current !== generation) return;
      status.textContent = 'Не удалось загрузить список моделей. ' + error.message;
      retry.hidden = false;
    }
  }

  form.addEventListener('change', event => {
    for (const size of sizes) {
      if (event.target.id === size + '-provider') fillModels(size);
      if ([size + '-provider', size + '-model'].includes(event.target.id)) fillEfforts(size, $(size + '-effort').value);
    }
    void save(Object.fromEntries(sizes.map(size =>
      [size, {
        provider: $(size + '-provider').value,
        model: $(size + '-model').value,
        effort: $(size + '-effort').value,
      }])));
  });
  $('reset-settings').addEventListener('click', () => {
    show({});
    void save({});
  });
  $('open-settings').addEventListener('click', () => {
    panel.showModal();
    void load();
  });
  retry.addEventListener('click', load);
  $('close-settings').addEventListener('click', () => panel.close());
}
