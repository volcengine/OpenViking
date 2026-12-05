import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { copilotLoginProblem, copilotOwnProvider, copilotProvider, copilotProviderSession } from '../src/copilot-runtime.mjs';

describe('a Copilot provider named in the environment', () => {
  const env = {
    COPILOT_PROVIDER_BASE_URL: 'http://127.0.0.1:9/v1',
    COPILOT_PROVIDER_API_KEY: 'k',
    COPILOT_MODEL: 'm1',
  };

  it('is none without a base URL', () => {
    assert.equal(copilotProvider({ COPILOT_PROVIDER_API_KEY: 'k' }), null);
    assert.equal(copilotOwnProvider({}), false);
    assert.deepEqual(copilotProviderSession(null, 'x'), {});
  });

  it('is the session\'s one provider and model, with the GitHub API off', () => {
    const provider = copilotProvider(env);
    assert.deepEqual(provider, { name: 'env', type: 'openai', baseUrl: env.COPILOT_PROVIDER_BASE_URL, apiKey: 'k' });
    assert.deepEqual(copilotProviderSession(provider, 'env/m2', env), {
      model: 'env/m2',
      inference: { providers: [provider], models: [{ id: 'm2', provider: 'env' }], defaultProvider: 'env' },
      github: { capi: { enabled: false } },
    });
    assert.equal(copilotProviderSession(provider, undefined, env).model, 'env/m1', 'COPILOT_MODEL when none is asked for');
  });

  it('needs no GitHub sign-in', () => {
    assert.equal(copilotLoginProblem({ isAuthenticated: false }, env), null);
  });
});
