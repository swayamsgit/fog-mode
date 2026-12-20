import * as path from 'path';
import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';

const SERVICES = path.join(__dirname, '..', '..', 'services');
const WEB = path.join(__dirname, '..', '..', 'web');

export class FogModeStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    // Corridor scores are reused across viewers of the same route and hour.
    const cache = new dynamodb.Table(this, 'CorridorCache', {
      tableName: 'fogmode-corridor-cache',
      partitionKey: { name: 'routeKey', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const riskApi = new lambda.Function(this, 'RiskApi', {
      functionName: 'fogmode-risk-api',
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'handler.handler',
      code: lambda.Code.fromAsset(path.join(SERVICES, 'risk_api')),
      timeout: Duration.seconds(20),
      memorySize: 512,
      tracing: lambda.Tracing.ACTIVE,
      environment: {
        CACHE_TABLE: cache.tableName,
        CACHE_TTL_SECONDS: '900',
        SAMPLE_POINTS: '22',
        POWERTOOLS_SERVICE_NAME: 'fogmode-risk',
      },
    });
    cache.grantReadWriteData(riskApi);

    const advisor = new lambda.Function(this, 'Advisor', {
      functionName: 'fogmode-advisor',
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'handler.handler',
      code: lambda.Code.fromAsset(path.join(SERVICES, 'advisor')),
      timeout: Duration.seconds(30),
      memorySize: 512,
      environment: {
        // "bedrock" turns the Strands agent on against Amazon Bedrock; offline composes the
        // same brief deterministically so the endpoint answers without a model call.
        FOGMODE_MODEL: 'offline',
        BEDROCK_MODEL_ID: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
      },
    });

    const api = new apigwv2.HttpApi(this, 'HttpApi', {
      description: 'Fog Mode corridor risk API',
      corsPreflight: {
        allowOrigins: ['*'],
        allowMethods: [apigwv2.CorsHttpMethod.GET, apigwv2.CorsHttpMethod.POST],
      },
    });
    api.addRoutes({
      path: '/risk',
      methods: [apigwv2.HttpMethod.GET],
      integration: new HttpLambdaIntegration('RiskIntegration', riskApi),
    });
    api.addRoutes({
      path: '/advise',
      methods: [apigwv2.HttpMethod.POST],
      integration: new HttpLambdaIntegration('AdvisorIntegration', advisor),
    });

    // The same static build that runs on the demo host, served from CloudFront when deployed.
    const site = new s3.Bucket(this, 'Site', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    const distribution = new cloudfront.Distribution(this, 'SiteDistribution', {
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(site),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      },
    });
    new s3deploy.BucketDeployment(this, 'SiteDeployment', {
      sources: [s3deploy.Source.asset(WEB)],
      destinationBucket: site,
      distribution,
      distributionPaths: ['/*'],
    });

    new CfnOutput(this, 'ApiUrl', { value: api.apiEndpoint });
    new CfnOutput(this, 'SiteUrl', { value: `https://${distribution.distributionDomainName}` });
    new CfnOutput(this, 'CacheTable', { value: cache.tableName });
  }
}
