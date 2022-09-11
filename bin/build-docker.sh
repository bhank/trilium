#!/usr/bin/env bash

VERSION=`jq -r ".version" package.json`
SERIES=${VERSION:0:4}-latest

cat package.json | grep -v electron > server-package.json

#sudo docker build -t zadam/trilium:$VERSION --network host -t zadam/trilium:$SERIES .
docker build -t bhank/trilium:$VERSION --network host -t bhank/trilium:$SERIES .

if [[ $VERSION != *"beta"* ]]; then
  #sudo docker tag zadam/trilium:$VERSION zadam/trilium:latest
  docker tag bhank/trilium:$VERSION bhank/trilium:latest
fi
