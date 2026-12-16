# go-to-k/cdkd#8418: the local build `--image-override` puts in place of
# UndeployedRepoTask's image, whose repository the deployed stack lacks.
FROM public.ecr.aws/nginx/nginx:alpine
RUN echo 'ecr-pull-undeployed-repo-sentinel-8418' > /usr/share/nginx/html/index.html
