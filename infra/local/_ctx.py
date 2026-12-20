"""A stand-in for the Lambda context object, so the real handlers can be invoked off Lambda."""
from __future__ import annotations


class LambdaContextStub:
    function_name = "fogmode-local"
    function_version = "$LATEST"
    invoked_function_arn = "arn:aws:lambda:ap-south-1:000000000000:function:fogmode-local"
    memory_limit_in_mb = 512
    aws_request_id = "00000000-0000-0000-0000-000000000000"
    log_group_name = "/aws/lambda/fogmode-local"
    log_stream_name = "local"

    def get_remaining_time_in_millis(self) -> int:
        return 30000
