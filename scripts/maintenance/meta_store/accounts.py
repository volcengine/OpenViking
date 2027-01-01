# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Import the local account registry without bootstrapping or issuing new keys."""

import json
from collections import Counter
from datetime import datetime, timezone
from functools import partial
from pathlib import Path
from uuid import uuid4

from sqlalchemy import select

from openviking.core.identifiers import validate_account_id
from openviking.server.account_stores.credential_codec import (
    legacy_credential_lookup,
    validate_legacy_argon2,
)
from openviking.server.account_stores.models import (
    GroupCreate,
    UserCreate,
    validate_frozen_files,
    validate_write_batch,
)
from openviking.server.account_stores.sql_schema import (
    Account,
    Credential,
    Group,
    GroupMember,
    User,
)
from openviking.server.account_stores.sqlite import SQLiteAccountStore
from openviking_cli.exceptions import InvalidArgumentError
from scripts.maintenance.meta_store import MigrationError
from scripts.maintenance.task_store.migrate_file_to_sqlite import SourceReader


def _deletion(record: dict) -> dict:
    deletion = record.get("deletion")
    if deletion is None:
        return {}
    fields = ("task_id", "owner_account_id", "owner_user_id")
    if not all(isinstance(deletion.get(key), str) and deletion[key] for key in fields):
        raise MigrationError("Incomplete deletion record")
    return {f"deletion_{key}": deletion[key] for key in fields}


async def _insert_account(store, account_id, info, users, groups):
    # The public create_account API creates an administrator. File registries can
    # have no administrator and can contain pending deletion fences.
    service = store._service_name
    values = _deletion(info)
    if info.get("created_at"):
        created = datetime.fromisoformat(info["created_at"].replace("Z", "+00:00"))
        if created.tzinfo:
            created = created.astimezone(timezone.utc).replace(tzinfo=None)
        values["created_at"] = created
    async with store._transaction() as session:
        account = Account(service_name=service, account_id=account_id, **values)
        session.add(account)
        await session.flush()
        scope = {"service_name": service, "account_pk": account.account_pk}
        identities = {}
        for name, user in sorted(users.items()):
            role = user.get("role", "user")
            validate_write_batch([UserCreate(name, role)], UserCreate)
            frozen = validate_frozen_files(user.get("frozen_files", []), name)
            identities[name] = User(
                **scope,
                user_id=name,
                role=role,
                frozen_files=json.dumps(frozen) if frozen else None,
                **_deletion(user),
            )
        session.add_all(identities.values())
        group_rows = {}
        for name in sorted(groups):
            validate_write_batch([GroupCreate(name)], GroupCreate)
            group_rows[name] = Group(**scope, group_id=name)
        session.add_all(group_rows.values())
        await session.flush()
        for user_id, identity in identities.items():
            key = users[user_id].get("key")
            if not key:
                continue
            if key.startswith("$argon2"):
                try:
                    validate_legacy_argon2(key)
                except InvalidArgumentError:
                    raise MigrationError(
                        "Invalid or unsupported legacy Argon2 credential"
                    ) from None
                prefix = users[user_id].get("key_prefix", "")
                if not isinstance(prefix, str) or len(prefix) > 8 or not prefix.isascii():
                    raise MigrationError("Invalid legacy credential prefix")
                session.add(
                    Credential(
                        credential_id=uuid4().hex,
                        service_name=service,
                        user_pk=identity.user_pk,
                        active_user_pk=identity.user_pk,
                        material=key,
                        lookup_digest=legacy_credential_lookup(account_id, user_id),
                        prefix=prefix,
                        sequence=1,
                    )
                )
            else:
                session.add(
                    store._new_credential(account_id, user_id, identity.user_pk, key, sequence=1)
                )
        for name, group in group_rows.items():
            for member in groups[name].get("members", []):
                session.add(
                    GroupMember(
                        **scope, group_pk=group.group_pk, user_pk=identities[member].user_pk
                    )
                )


async def _read_registry(reader: SourceReader, root: Path, account_id: str, name: str) -> dict:
    path = root / account_id / "_system" / f"{name}.json"
    return (await reader.read_json(path, account_id))[name] if path.is_file() else {}


async def migrate_accounts(
    root: Path, reader: SourceReader, store: SQLiteAccountStore
) -> dict[str, int]:
    registry = root / "_system/accounts.json"
    accounts = (
        (await reader.read_json(registry, "_system"))["accounts"] if registry.is_file() else {}
    )
    for file in ("users.json", "groups.json"):
        if any(path.parent.parent.name not in accounts for path in root.glob(f"*/_system/{file}")):
            raise MigrationError("Account registry is missing an identity directory")
    counts = Counter(
        {model.__tablename__: 0 for model in (Account, User, Credential, Group, GroupMember)}
    )
    for account_id, info in sorted(accounts.items()):
        if validate_account_id(account_id):
            raise MigrationError("Invalid account ID in File registry")
        users = await _read_registry(reader, root, account_id, "users")
        groups = await _read_registry(reader, root, account_id, "groups")
        await store._sql_runtime.run(
            partial(_insert_account, store, account_id, info, users, groups)
        )
        counts[Account.__tablename__] += 1
        counts[User.__tablename__] += len(users)
        counts[Credential.__tablename__] += sum(bool(u.get("key")) for u in users.values())
        counts[Group.__tablename__] += len(groups)
        counts[GroupMember.__tablename__] += sum(len(g.get("members", [])) for g in groups.values())

        # No original key is available for hashes: verify material and its owner
        # index by reading them back, rather than authenticating the hash as a key.
        async def read_legacy_credentials(account_id=account_id):
            async with store._session_factory() as session:
                return (
                    await session.execute(
                        select(User.user_id, Credential.material, Credential.lookup_digest)
                        .join(Credential, Credential.user_pk == User.user_pk)
                        .join(Account, Account.account_pk == User.account_pk)
                        .where(
                            Account.service_name == store._service_name,
                            Account.account_id == account_id,
                            Credential.revoked.is_(False),
                        )
                    )
                ).all()

        legacy = {
            uid: (user["key"], legacy_credential_lookup(account_id, uid))
            for uid, user in users.items()
            if isinstance(user.get("key"), str) and user["key"].startswith("$argon2")
        }
        if legacy:
            rows = await store._sql_runtime.run(read_legacy_credentials)
            if {
                uid: (material, digest) for uid, material, digest in rows if uid in legacy
            } != legacy:
                raise MigrationError("Legacy account credential readback mismatch")
        state = await store.export_account_state(account_id)
        if info.get("deletion") is not None:
            if (
                not state
                or state["status"] != "deleting"
                or await store.get_deletion(account_id) != info["deletion"]
            ):
                raise MigrationError("Account deletion fence mismatch")
            continue
        for user_id, user in users.items():
            if user.get("deletion") is not None:
                if await store.get_deletion(account_id, user_id) != user["deletion"]:
                    raise MigrationError("User deletion fence mismatch")
            elif (
                user.get("key")
                and user_id not in legacy
                and await store.verify_api_key(
                    user["key"], account_id_hint=account_id, user_id_hint=user_id
                )
                != (account_id, user_id)
            ):
                raise MigrationError("Account credential verification failed")
        expected = {
            "status": "active",
            "users": {
                uid: {
                    "role": user.get("role", "user"),
                    "frozen_files": validate_frozen_files(user.get("frozen_files", []), uid),
                    "deleting": user.get("deletion") is not None,
                }
                for uid, user in users.items()
            },
            "groups": {gid: sorted(group.get("members", [])) for gid, group in groups.items()},
        }
        if state != expected:
            raise MigrationError("Account state mismatch")
    return dict(counts)
