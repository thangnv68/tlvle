docker build -t vless-dashboard:latest .

docker run -d \
  --name vless-node \
  --restart always \
  -p 8080:8080 \
  -e PORT=8080 \
  -e UUID="d342d11e-d424-4583-b36e-524ab1f0afa4" \
  vless-dashboard:latest