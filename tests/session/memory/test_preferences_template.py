from openviking.session.memory.dataclass import MemoryFile
from openviking.session.memory.memory_type_registry import MemoryTypeRegistry
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
from openviking.session.memory.utils.uri import generate_uri


def _preferences_schema():
    return MemoryTypeRegistry().get("preferences")


def test_builtin_preferences_identity_is_subject_scope_and_topic_only():
    schema = _preferences_schema()

    assert schema.filename_template == "{{ topic|lower }}.md"
    assert [field.name for field in schema.fields] == ["topic", "content"]
    assert schema.identity_fields() == ("peer_id", "topic")
    assert schema.directory_maintenance is None
    assert "{{ user" not in schema.embedding_template
    assert "organized by topic" in schema.abstract_template


def test_display_aliases_do_not_fragment_preference_uri():
    schema = _preferences_schema()
    base = {"topic": "Communication Style", "content": "Prefer concise replies."}

    canonical = generate_uri(schema, base, user_space="u1")
    with_alias = generate_uri(
        schema,
        {**base, "user": "赵工"},
        user_space="u1",
    )

    assert canonical == "viking://user/u1/memories/preferences/communication_style.md"
    assert with_alias == canonical


def test_legacy_alias_directory_cards_remain_readable():
    uri = "viking://user/u1/memories/preferences/赵工/communication_style.md"
    legacy = MemoryFile(
        uri=uri,
        memory_type="preferences",
        extra_fields={"memory_type": "preferences", "user": "赵工", "topic": "communication_style"},
        content="- Prefer concise replies.",
    )

    restored = MemoryFileUtils.read(MemoryFileUtils.write(legacy), uri=uri)

    assert restored.uri == uri
    assert restored.extra_fields["user"] == "赵工"
    assert restored.extra_fields["topic"] == "communication_style"
    assert restored.content == "- Prefer concise replies."


def test_self_and_peer_preferences_stay_isolated_by_scope():
    schema = _preferences_schema()
    fields = {"topic": "communication_style", "content": "Prefer concise replies."}

    self_uri = generate_uri(schema, fields, user_space="u1")
    peer_uri = generate_uri(schema, fields, user_space="u1/peers/p1")

    assert self_uri == "viking://user/u1/memories/preferences/communication_style.md"
    assert peer_uri == ("viking://user/u1/peers/p1/memories/preferences/communication_style.md")
