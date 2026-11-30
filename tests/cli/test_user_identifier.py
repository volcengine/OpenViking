"""Tests for account/user-only UserIdentifier."""

import pytest

from openviking_cli.session.user_id import UserIdentifier


class TestUserIdentifier:
    """Verify that UserIdentifier is keyed by account/user only."""

    def test_same_user_produces_same_space(self):
        u1 = UserIdentifier("acct", "alice")
        u2 = UserIdentifier("acct", "alice")
        assert u1.user_space_name() == u2.user_space_name()
        assert u1 == u2

    def test_different_users_produce_different_spaces(self):
        u1 = UserIdentifier("acct", "alpha")
        u2 = UserIdentifier("acct", "beta")
        assert u1.user_space_name() != u2.user_space_name()

    @pytest.mark.parametrize("user_id", [".", "..", "team:alice", "alice\n"])
    def test_user_id_rejects_unsafe_path_segments(self, user_id):
        with pytest.raises(ValueError):
            UserIdentifier("acct", user_id)

    @pytest.mark.parametrize("field", ["account_id", "user_id"])
    def test_identifier_length_limit(self, field):
        """Verify field accepts 64 characters and rejects 65; return no value."""
        identity = UserIdentifier(**{"account_id": "acct", "user_id": "alice", field: "a" * 64})
        assert getattr(identity, field) == "a" * 64
        with pytest.raises(ValueError, match=f"{field}.*64"):
            UserIdentifier(**{"account_id": "acct", "user_id": "alice", field: "a" * 65})
