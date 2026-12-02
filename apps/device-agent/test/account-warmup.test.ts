import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  pickIdentity,
  profileLooksEmpty,
  usernameLooksDefault,
  warmupPlan,
  watchDelayMs,
} from '../src/account-warmup';
import type { UiEl, UiScreen } from '../src/ui-automation';

const IG_PKG = 'com.instagram.android';

function el(partial: Partial<UiEl>): UiEl {
  return {
    text: '', desc: '', resId: '', cls: 'android.widget.TextView', pkg: IG_PKG,
    clickable: false, enabled: true, focused: false, bounds: [0, 0, 10, 10], parent: null,
    ...partial,
  };
}

function screen(els: UiEl[]): UiScreen {
  return { xml: '', pkg: IG_PKG, els };
}

describe('warmup plan', () => {
  it('grows the session as the account warms up', () => {
    const cold = warmupPlan('cold');
    const warming = warmupPlan('warming');
    const warm = warmupPlan('warm');
    assert.ok(cold.videos < warming.videos && warming.videos < warm.videos);
    assert.ok(cold.likes <= warming.likes && warming.likes <= warm.likes);
    assert.ok(cold.likeProbability < 0.3);
    // Неизвестная стадия ведёт себя как самая осторожная.
    assert.deepEqual(warmupPlan('unknown'), cold);
  });

  it('keeps watch time inside a human band', () => {
    assert.equal(watchDelayMs(() => 0), 6_000);
    assert.equal(watchDelayMs(() => 1), 17_000);
    assert.ok(watchDelayMs() <= 17_000);
  });
});

describe('identity pool', () => {
  it('adds the niche and keeps an ASCII fallback', () => {
    const id = pickIdentity(() => 0, 'дом');
    assert.ok(id.ru.startsWith('делюсь находками'));
    assert.ok(id.ru.endsWith('. дом'));
    assert.ok(/^[a-z ]+\. дом$/.test(id.ascii));
  });

  it('spots marketplace-style logins', () => {
    assert.equal(usernameLooksDefault('user12345'), true);
    assert.equal(usernameLooksDefault('id_8891234'), true);
    assert.equal(usernameLooksDefault('anya.kim'), false);
  });
});

describe('profile emptiness', () => {
  it('flags a profile with only a generated name', () => {
    const s = screen([
      el({ resId: `${IG_PKG}:id/full_name`, text: 'user9912' }),
      el({ resId: `${IG_PKG}:id/bio`, text: '' }),
    ]);
    assert.equal(profileLooksEmpty(s, 'user9912'), true);
  });

  it('does not touch a filled profile', () => {
    const s = screen([
      el({ resId: `${IG_PKG}:id/full_name`, text: 'Аня' }),
      el({ resId: `${IG_PKG}:id/bio`, text: 'ищу лучшее каждый день' }),
    ]);
    assert.equal(profileLooksEmpty(s, 'anya.kim'), false);
  });

  it('is undecided when the layout is unknown', () => {
    assert.equal(profileLooksEmpty(screen([el({ text: 'Подписки' })]), 'anya.kim'), undefined);
  });
});
