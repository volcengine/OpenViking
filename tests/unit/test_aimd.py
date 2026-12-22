# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from openviking.utils.aimd import AimdState
from openviking.utils.model_aimd import ModelAimd


def test_decrease_uses_epoch_and_integer_floor_even_at_one():
    state = AimdState(7)
    assert state.limited(0)
    assert (state.limit, state.epoch, state._epoch) == (3, 1, 1)
    assert not state.limited(0)
    assert state.limited(1)
    assert state.limit == 1
    assert state.limited(2)
    assert (state.limit, state.epoch) == (1, 3)


def test_growth_keeps_epoch_and_ceiling():
    state = AimdState(3)
    assert not state.increase(0)
    state.limited(0)
    assert not state.increase(0)
    assert state.increase(1)
    assert state.increase(1)
    assert not state.increase(1)
    assert (state.limit, state.ceiling, state.epoch) == (3, 3, 1)


def test_configuration_only_shrinks_and_does_not_change_epoch():
    state = AimdState(8)
    assert state.configure(2)
    assert (state.limit, state.ceiling, state.epoch) == (2, 2, 0)
    assert not state.configure(9)
    assert (state.limit, state.ceiling) == (2, 9)
    assert state.configure(0)
    assert state.limit == state.ceiling == 1


def test_model_reuses_state_without_changing_recovery(monkeypatch):
    monkeypatch.setattr("openviking.utils.model_aimd.time.monotonic", lambda: 100.0)
    model = ModelAimd(8)
    assert isinstance(model, AimdState)
    assert model._limited(0, 0) == 1.0
    assert (model.limit, model.epoch, model.cooldown_until) == (4, 1, 101.0)
    model._reached_limit = True
    for _ in range(4):
        model._succeeded(1)
    assert (model.limit, model.epoch) == (5, 1)
    assert model._limited(0, 1) == 0
    assert model._limited(1, 1) == 1
    assert model._limited(2, 2) == 5
    assert model.limit == 1 and model._probing
    model._succeeded(2)
    assert model._probing
    model._succeeded(model.epoch)
    assert not model._probing and model.cooldown_until == 0
