import {OrderGateway} from './order.gateway';
import {place} from './checkout';
import {staff} from '../room-bookings/stay';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { GuestOrJwtGuard } from '../room-sessions/guest-access';
import { PrismaService } from '../prisma/prisma.service';
import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Logger,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Request,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { FastifyReply } from 'fastify';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { QueryProcessorInterceptor } from '../common/query-processor.interceptor';
import {
  Order,
  CreateOrderDto,
  UpdateOrderDto,
  UpdateOrderStatusDto,
} from './order.dto';
import { IOrderService } from './order.interface';
import {
  ALL_ORDER_STATUSES,
  ORDER_STATUS_FLOW,
  ORDER_STATUS_OPTIONS,
} from './order-status.enum';

const ADMIN_ROLES = ['super-admin', 'admin', 'hotel-management', 'hotel-staff', 'hotel-admin', 'management'];

@ApiTags('Orders API')
@Controller('/orders')
export class OrderController {
  private readonly logger = new Logger(OrderController.name);

  constructor(
    private db: PrismaService,private events:OrderGateway,
    @Inject('IOrderService')
    private readonly orderService: IOrderService,
  ) {}

  private async activeStay(user: any) {
    const stay = await this.db.roomSession.findFirst({
      where: { roomId:user.userId, id:user.sessionId, status:'active' },
      orderBy:{startedAt:'desc'}
    });
    if (stay?.bookingId && (!user.device||user.bookingId!==stay.bookingId))throw new ForbiddenException('Scan the booking QR');
    if (!stay?.startedAt || !stay.hotelId) throw new ForbiddenException('Stay ended');
    return stay;
  }

  @UseGuards(GuestOrJwtGuard)
  @Post()
  @ApiOperation({ summary: 'Create a new order' })
  @ApiResponse({
    status: 201,
    description: 'The order has been successfully created.',
  })
  async create(
    @Request() req,
    @Body() createOrderDto: CreateOrderDto,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      if (req.user.type === 'room') {
        const {userId:roomId} = req.user;
        const session = await this.activeStay(req.user);
        if(session.bookingId){
          const data=await place(this.db,req.user,createOrderDto,this.events);
          reply.code(201).send({data});
          return;
        }
        const lines = createOrderDto.orderProducts;
        if (!Array.isArray(lines) || !lines.length || lines.some(line =>
          !line || typeof line.productId !== 'string' || !/^[a-f0-9]{24}$/i.test(line.productId) ||
          !Number.isSafeInteger(line.quantity) || line.quantity < 1)) throw new BadRequestException('Invalid products');
        const products = await this.db.product.findMany({
          where: {id:{in:lines.map(line=>line.productId)},hotelId:session.hotelId},
          select:{id:true,price:true}
        });
        createOrderDto = {roomId,hotelId:session.hotelId,orderProducts:lines.map(({productId,quantity})=>{
          const product = products.find(p=>p.id === productId);
          if (!product) throw new BadRequestException('Product unavailable');
          return {productId,quantity,price:product.price};
        })};
      }
      if(req.user.type!=='room'){
        const {hotelId,userId,orderProducts}=createOrderDto;
        const scope=await staff(this.db,req.user);
        if(scope&&scope!==hotelId)throw new ForbiddenException();
        createOrderDto={hotelId,userId,orderProducts};
      }
      const order = await this.orderService.create(createOrderDto);
      reply.code(201).send({
        statusCode: 201,
        statusMessage: 'Success',
        data: req.user.sessionId ? guestOrder(order) : order,
      });
    } catch (error) {
      this.logger.error(`Error creating order: ${error.message}`, error.stack);
      reply.code(error.status || 500).send({
        statusCode: error.status || 500,
        statusMessage: 'Failed',
        error: error.status ? error.message : 'Could not confirm the order. Check Orders before retrying.',
      });
    }
  }

  @Get('/tracking/statuses')
  @ApiOperation({ summary: 'Get order tracking statuses' })
  async getTrackingStatuses(@Res() reply: FastifyReply): Promise<void> {
    reply.code(200).send({
      statusCode: 200,
      statusMessage: 'Success',
      data: ORDER_STATUS_OPTIONS,
    });
  }

  @Get('/tracking/me')
  @UseGuards(GuestOrJwtGuard)
  @ApiOperation({
    summary: 'Get order tracking for the authenticated customer or room',
  })
  async findMyTrackingOrders(
    @Request() req,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      if(req.user.bookingId){
        const orders=await this.db.order.findMany({where:{bookingId:req.user.bookingId,hidden:false},orderBy:{createdAt:'desc'}});
        reply.send({data:orders.map(({placedBy,refundRef,cashReceivedBy,cashRefundedBy,items,...o})=>({...o,mine:placedBy===req.user.device,OrderProduct:(items as any[]).map(i=>({...i,product:{id:i.productId,name:i.name}}))}))});
        return;
      }
      const orders =
        req.user.type === 'room'
          ? await this.orderService.findByRoom(req.user.userId, (await this.activeStay(req.user)).startedAt)
          : await this.orderService.findByUser(req.user.userId);

      reply.code(200).send({
        statusCode: 200,
        statusMessage: 'Success',
        data: req.user.sessionId ? orders.map(guestOrder) : orders,
      });
    } catch (error) {
      this.logger.error(
        `Error fetching my order tracking: ${error.message}`,
        error.stack,
      );
      reply.code(error.status || 500).send({
        statusCode: error.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...ADMIN_ROLES)
  @Get('/tracking/hotel/:hotelId')
  @ApiOperation({ summary: 'Get order tracking by hotel ID for admin views' })
  async findHotelTrackingOrders(
    @Param('hotelId') hotelId: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      const orders = await this.orderService.findByHotel(hotelId);
      reply.code(200).send({
        statusCode: 200,
        statusMessage: 'Success',
        data: orders,
      });
    } catch (error) {
      this.logger.error(
        `Error fetching hotel order tracking: ${error.message}`,
        error.stack,
      );
      reply.code(error.status || 500).send({
        statusCode: error.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...ADMIN_ROLES)
  @Get()
  @ApiOperation({ summary: 'Get all orders' })
  @ApiQuery({
    name: 'page',
    required: false,
    type: Number,
    description: 'Page number for pagination',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Number of items per page',
  })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description: 'Search term for filtering orders',
  })
  @ApiQuery({
    name: 'sortBy',
    required: false,
    type: String,
    description: 'Field to sort by',
  })
  @ApiQuery({
    name: 'sortOrder',
    required: false,
    enum: ['asc', 'desc'],
    description: 'Sort order (ascending or descending)',
  })
  @ApiQuery({
    name: 'hidden',
    required: false,
    type: Boolean,
    description: 'Include hidden orders (default: false)',
  })
  @ApiQuery({
    name: 'hotelId',
    required: false,
    type: String,
    description: 'Filter orders by hotel ID',
  })
  @ApiQuery({
    name: 'customerId',
    required: false,
    type: String,
    description: 'Filter orders by customer ID (userId)',
  })
  @ApiQuery({
    name: 'roomId',
    required: false,
    type: String,
    description: 'Filter orders by room ID',
  })
  @ApiQuery({
    name: 'status',
    required: false,
    type: String,
    description: 'Filter orders by tracking status. Can be one of ALL_ORDER_STATUSES, or "active" (pending, received, in_progress), "canceled_by_admin", "canceled_by_customer".',
  })
  @UseInterceptors(QueryProcessorInterceptor)
  async findAll(@Request() req,
    @Query() query: Record<string, any>,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      const hotelId=await staff(this.db,req.user);
      if(hotelId)query.hotelId=hotelId;
      const orders = await this.orderService.findAll(query);
      reply.code(200).send({
        statusCode: 200,
        statusMessage: 'Success',
        data: orders,
      });
    } catch (error) {
      this.logger.error(`Error fetching orders: ${error.message}`, error.stack);
      reply.code(error.status || 500).send({
        statusCode: error.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...ADMIN_ROLES)
  @Get('/hotel/:hotelId')
  @ApiOperation({ summary: 'Get orders by hotel ID' })
  async findByHotel(
    @Param('hotelId') hotelId: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      const orders = await this.orderService.findByHotel(hotelId);
      reply.code(200).send({
        statusCode: 200,
        statusMessage: 'Success',
        data: orders,
      });
    } catch (error) {
      this.logger.error(
        `Error fetching orders by hotel: ${error.message}`,
        error.stack,
      );
      reply.code(error.status || 500).send({
        statusCode: error.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...ADMIN_ROLES)
  @Get('/customer/:customerId')
  @ApiOperation({ summary: 'Get orders by customer ID' })
  async findByCustomer(
    @Param('customerId') customerId: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      const orders = await this.orderService.findByUser(customerId);
      reply.code(200).send({
        statusCode: 200,
        statusMessage: 'Success',
        data: orders,
      });
    } catch (error) {
      this.logger.error(
        `Error fetching orders by customer: ${error.message}`,
        error.stack,
      );
      reply.code(error.status || 500).send({
        statusCode: error.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...ADMIN_ROLES)
  @Get('/room/:roomId')
  @ApiOperation({ summary: 'Get orders by room ID' })
  async findByRoom(
    @Param('roomId') roomId: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      const orders = await this.orderService.findByRoom(roomId);
      reply.code(200).send({
        statusCode: 200,
        statusMessage: 'Success',
        data: orders,
      });
    } catch (error) {
      this.logger.error(
        `Error fetching orders by room: ${error.message}`,
        error.stack,
      );
      reply.code(error.status || 500).send({
        statusCode: error.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...ADMIN_ROLES)
  @Get('/hotel/:hotelId/customer/:customerId')
  @ApiOperation({ summary: 'Get orders by hotel and customer ID' })
  async findByHotelAndCustomer(
    @Param('hotelId') hotelId: string,
    @Param('customerId') customerId: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      const orders = await this.orderService.findByHotelAndUser(
        hotelId,
        customerId,
      );
      reply.code(200).send({
        statusCode: 200,
        statusMessage: 'Success',
        data: orders,
      });
    } catch (error) {
      this.logger.error(
        `Error fetching orders by hotel and customer: ${error.message}`,
        error.stack,
      );
      reply.code(error.status || 500).send({
        statusCode: error.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...ADMIN_ROLES)
  @Get('/:id')
  @ApiOperation({ summary: 'Get an order by id' })
  async findOne(
    @Param('id') id: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      const order = await this.orderService.findOne(id);
      reply.code(200).send({
        statusCode: 200,
        statusMessage: 'Success',
        data: order,
      });
    } catch (error) {
      this.logger.error(`Error fetching order: ${error.message}`, error.stack);
      reply.code(error.status || 500).send({
        statusCode: error.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  private async ensureStaff(req:any,id:string){
    const hotelId=await staff(this.db,req.user);
    if(hotelId&&!await this.db.order.count({where:{id,hotelId}}))throw new ForbiddenException();
  }
  // ── Admin-only endpoints ──────────────────────────────────────────────

  @Put('/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...ADMIN_ROLES)
  @ApiOperation({ summary: 'Update an order (admin only)' })
  async update(@Request() req,
    @Param('id') id: string,
    @Body() updateOrderDto: UpdateOrderDto,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      await this.ensureStaff(req,id);
      const order = await this.orderService.update(id, updateOrderDto);
      reply.code(200).send({
        statusCode: 200,
        statusMessage: 'Success',
        data: order,
      });
    } catch (error) {
      this.logger.error(`Error updating order: ${error.message}`, error.stack);
      reply.code(error.status || 500).send({
        statusCode: error.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  @Patch('/:id/status')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...ADMIN_ROLES)
  @ApiOperation({ summary: 'Update an order tracking status (admin only)' })
  async updateStatus(@Request() req,
    @Param('id') id: string,
    @Body() updateOrderStatusDto: UpdateOrderStatusDto,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      await this.ensureStaff(req,id);
      const order = await this.orderService.updateStatus(
        id,
        updateOrderStatusDto.status,
      );
      reply.code(200).send({
        statusCode: 200,
        statusMessage: 'Success',
        data: order,
      });
    } catch (error) {
      this.logger.error(
        `Error updating order status: ${error.message}`,
        error.stack,
      );
      reply.code(error.status || 500).send({
        statusCode: error.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  // ── Cancel endpoint (both admin and customer/room) ────────────────────

  @Patch('/:id/cancel')
  @UseGuards(GuestOrJwtGuard)
  @ApiOperation({
    summary: 'Cancel an order (available to both admin and customer before done status)',
  })
  async cancelOrder(
    @Request() req,
    @Param('id') id: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      if (req.user.type === 'room') {
        const stay = await this.activeStay(req.user);
        const own = await this.db.order.findFirst({where:{
          id,roomId:stay.roomId,hotelId:stay.hotelId,bookingId:stay.bookingId||undefined,placedBy:req.user.device,createdAt:{gte:stay.startedAt},hidden:false
        }});
        if (!own) throw new ForbiddenException('Order outside this stay');
      }else await this.ensureStaff(req,id);
      const cancelledBy = req.user.type === 'human' ? 'admin' : 'customer';
      const order = await this.orderService.cancelOrder(id, cancelledBy);
      reply.code(200).send({
        statusCode: 200,
        statusMessage: 'Success',
        data: req.user.sessionId ? guestOrder(order) : order,
      });
    } catch (error) {
      this.logger.error(
        `Error cancelling order: ${error.message}`,
        error.stack,
      );
      reply.code(error.status || 500).send({
        statusCode: error.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  // ── Admin-only endpoint ───────────────────────────────────────────────

  @Delete('/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...ADMIN_ROLES)
  @ApiOperation({ summary: 'Delete an order (admin only)' })
  async remove(
    @Param('id') id: string,
    @Request() req,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      await this.orderService.remove(id, await staff(this.db, req.user, true));
      reply.code(200).send({
        statusCode: 200,
        statusMessage: 'Success',
      });
    } catch (error) {
      this.logger.error(`Error deleting order: ${error.message}`, error.stack);
      reply.code(error.status || 500).send({
        statusCode: error.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }
}

function guestOrder({ room, hotel, user, placedBy,refundRef,cashReceivedBy,cashRefundedBy,...order }: any) {
  return order;
}
