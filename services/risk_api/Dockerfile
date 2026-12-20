# AWS base image: it ships the Lambda Runtime Interface Emulator, so this same container runs
# the function on Lambda and locally (docker run -p 9000:8080 ... then POST to :9000/2015-03-31/...).
FROM public.ecr.aws/lambda/python:3.12
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY fog.py handler.py ./
CMD ["handler.handler"]
