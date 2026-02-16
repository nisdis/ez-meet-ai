# Use an official Ubuntu base image
FROM ubuntu:22.04

# Install all required dependencies in advance, for performance
RUN apt-get update && \
    apt-get -y upgrade && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y \
    # cook
    make inkscape ffmpeg flac fdkaac vorbis-tools opus-tools zip unzip \
    wget \
    # redis
    lsb-release curl gpg \
    ca-certificates redis redis-server redis-tools \
    # web
    postgresql \
    # install
    dbus-x11 sed coreutils build-essential python-setuptools \
    # Other dependencies
    sudo git locales && \
    # Cleanup
    apt-get -y autoremove

RUN locale-gen en_US.UTF-8
ENV LANG=en_US.UTF-8

# Used for Docker-specific build logic in install.sh
ENV container=docker

RUN apt-get -y install wget, \
    make, \
    inkscape, \
    ffmpeg  , \
    flac, \
    fdkaac  , \
    vorbis-tools, \
    opus-tools  , \
    zip , \
    unzip   , \
    lsb-release  , \
    curl , \
    gpg  , \
    postgresql, \
    dbus-x11  , \
    sed   , \
    coreutils , \
    build-essential   , \
    python-setuptools , \ 
    && curl -fsSL https://packages.redis.io/gpg | \
    gpg --yes --dearmor -o /usr/share/keyrings/redis-archive-keyring.gpg &&  echo "deb [signed-by=/usr/share/keyrings/redis-archive-keyring.gpg] https://packages.redis.io/deb $(lsb_release -cs) main" | \
    tee /etc/apt/sources.list.d/redis.list && \
    apt-get update || true && apt-get -y install redis        

ENV NODE_VERSION="18.18.2"
RUN curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.7/install.sh | bash  
# ENV PATH=$NVM_DIR/versions/node/v$NODE_VERSION/bin:$PATH

RUN /bin/bash -c "source ~/.nvm/nvm.sh || true && \
    nvm install $NODE_VERSION && \
    nvm use $NODE_VERSION && \
    npm install -g yarn && \
    npm install -g pm2"  
WORKDIR /app

# Copy the repo, particularly environment variables with discord API keys
COPY . .
# Run first-time setup for faster restarts
RUN ./install.sh

# Expose app port
EXPOSE 3000
# Expose API port
EXPOSE 5029
# Start Craig
CMD ["sh", "-c", "/app/install.sh && sleep infinity"]
