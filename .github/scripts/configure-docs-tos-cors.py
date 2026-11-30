"""为文档 Bucket 配置公开读取的 CORS，并保留其他已有规则。"""

import os

import tos
from tos.models2 import CORSRule


def configure_cors():
    endpoint = os.environ["TOS_ENDPOINT"].removeprefix("https://").removeprefix(
        "http://"
    )
    if endpoint.startswith("tos-s3-"):
        endpoint = f"tos-{endpoint.removeprefix('tos-s3-')}"

    client = tos.TosClientV2(
        ak=os.environ["TOS_ACCESS_KEY"],
        sk=os.environ["TOS_SECRET_KEY"],
        region=os.environ["TOS_REGION"],
        endpoint=f"https://{endpoint}",
    )
    bucket = os.environ["TOS_BUCKET"]
    try:
        rules = client.get_bucket_cors(bucket).cors_rules or []
    except tos.exceptions.TosServerError as error:
        if error.code != "NoSuchCORSConfiguration":
            raise
        rules = []

    public_read = CORSRule(
        allowed_origins=["*"],
        allowed_methods=["GET", "HEAD"],
        allowed_headers=["*"],
        max_age_seconds=3600,
    )
    # 优先匹配通配来源，确保读取响应返回 *；重复运行不累积规则。
    other_rules = [
        rule
        for rule in rules
        if not (
            rule.allowed_origins == ["*"]
            and set(rule.allowed_methods or []) == {"GET", "HEAD"}
            and rule.allowed_headers == ["*"]
            and not rule.expose_headers
            and rule.max_age_seconds == 3600
            and not rule.response_vary
        )
    ]
    client.put_bucket_cors(bucket, [public_read, *other_rules])
    print("Docs Bucket CORS configured: Access-Control-Allow-Origin: * (GET/HEAD)")


if __name__ == "__main__":
    configure_cors()
