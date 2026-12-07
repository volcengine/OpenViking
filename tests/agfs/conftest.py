import pytest

from openviking.pyagfs import get_binding_client


@pytest.fixture(scope="session")
def ragfs_client_type():
    client_type, _ = get_binding_client()
    return client_type
