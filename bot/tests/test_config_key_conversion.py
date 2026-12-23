from vikingbot.config.loader import convert_keys, convert_to_camel


def test_option_keys_are_renamed_but_header_names_are_kept():
    written = {
        "ovServer": {
            "serverUrl": "http://ov.local",
            "extraHeaders": {"X-Api-Key": "k", "x_other": "v"},
        },
        "agents": [{"extra_headers": {"X-Tenant": "t"}}],
    }

    loaded = convert_keys(written)

    assert loaded["ov_server"]["server_url"] == "http://ov.local"
    assert loaded["ov_server"]["extra_headers"] == {"X-Api-Key": "k", "x_other": "v"}
    assert loaded["agents"] == [{"extra_headers": {"X-Tenant": "t"}}]
    saved = convert_to_camel(loaded)
    assert saved["ovServer"]["extraHeaders"] == {"X-Api-Key": "k", "x_other": "v"}
