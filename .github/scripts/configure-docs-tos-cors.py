"""为文档 Bucket 配置公开读取的 CORS，并保留其他已有规则。"""

import base64
import hashlib
import json
import os

import tos


def configure_cors():
    endpoint = os.environ["TOS_ENDPOINT"].removeprefix("https://").removeprefix("http://")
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
        # 固定 SDK 版本的请求层保留原始字段，绕过会丢弃 0/false 的模型序列化。
        response = client._req(bucket=bucket, method="GET", params={"cors": ""})
        rules = response.json_read().get("CORSRules") or []
    except tos.exceptions.TosServerError as error:
        if error.code != "NoSuchCORSConfiguration":
            raise
        rules = []

    public_read = {
        "AllowedOrigins": ["*"],
        "AllowedMethods": ["GET", "HEAD"],
        "AllowedHeaders": ["*"],
        "MaxAgeSeconds": 3600,
    }
    # 优先匹配通配来源；复用已有规则的原始字段，包括服务端补充的默认值。
    for index, rule in enumerate(rules):
        if (
            rule.get("AllowedOrigins") == ["*"]
            and set(rule.get("AllowedMethods") or []) == {"GET", "HEAD"}
            and rule.get("AllowedHeaders") == ["*"]
            and not rule.get("ExposeHeaders")
            and rule.get("MaxAgeSeconds") == 3600
            and not rule.get("ResponseVary")
        ):
            rules = [rule, *rules[:index], *rules[index + 1 :]]
            break
    else:
        rules = [public_read, *rules]
    data = json.dumps({"CORSRules": rules}).encode()
    client._req(
        bucket=bucket,
        method="PUT",
        params={"cors": ""},
        headers={
            "Content-Type": "application/json",
            "Content-MD5": base64.b64encode(hashlib.md5(data).digest()).decode(),
        },
        data=data,
    )
    print("Docs Bucket CORS configured: Access-Control-Allow-Origin: * (GET/HEAD)")


if __name__ == "__main__":
    configure_cors()
