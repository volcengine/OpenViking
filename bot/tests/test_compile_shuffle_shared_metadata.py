import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

from vikingbot.compile.ops.shuffle import Shuffle


async def test_history_lookups_share_concurrent_metadata_reads():
    root = "viking://resources/target"
    directory, page = f"{root}/group", f"{root}/group/topic.md"

    async def read_metadata(uri):
        await asyncio.sleep(0)
        return {"isDir": uri == directory}

    client = SimpleNamespace(
        find=AsyncMock(return_value={"resources": [{"uri": directory}]}),
        stat=AsyncMock(side_effect=read_metadata),
        list_resources=AsyncMock(return_value=[{"uri": page}]),
        read_raw=AsyncMock(return_value="Topic"),
    )
    shuffle = Shuffle(SimpleNamespace(client=client, target=root, skill_target=False))
    first, second = await asyncio.gather(shuffle.candidates("one"), shuffle.candidates("two"))
    assert first == second == [{"uri": page, "description": "Topic"}]
    assert client.find.await_count == 2
    client.stat.assert_awaited_once_with(directory)
    client.list_resources.assert_awaited_once_with(directory, node_limit=4)
    client.read_raw.assert_awaited_once_with(page, limit=16)
