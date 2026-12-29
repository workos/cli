import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../commands/setup.js', () => ({
  maybeOfferSkillsUpdate: vi.fn(),
}));

const { maybeOfferSkillsUpdate } = await import('../commands/setup.js');
const { markCommandCanceled, runPostCommandOffers, resetPostCommandStateForTests } = await import('./post-command.js');

describe('runPostCommandOffers', () => {
  afterEach(() => {
    vi.clearAllMocks();
    resetPostCommandStateForTests();
  });

  it('offers the skills update after a command that was not canceled', async () => {
    await runPostCommandOffers('organization.list');

    expect(maybeOfferSkillsUpdate).toHaveBeenCalledOnce();
    expect(maybeOfferSkillsUpdate).toHaveBeenCalledWith('organization.list');
  });

  it('makes no offer after a canceled command', async () => {
    markCommandCanceled();

    await runPostCommandOffers('install');

    expect(maybeOfferSkillsUpdate).not.toHaveBeenCalled();
  });
});
